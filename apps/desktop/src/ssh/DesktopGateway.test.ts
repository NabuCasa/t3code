// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test the actual HTTP and WebSocket wire protocol.
import * as NodeHttp from "node:http";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  gatewaySocketPath,
  allowMediaRedirect,
  listenForGateway,
  createDesktopGateway,
  validGateway,
  gatewayOrigin,
} from "./DesktopGateway.ts";

async function listen(server: NodeHttp.Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing port");
  return addr.port;
}

describe("Desktop gateway", () => {
  const secret = "a".repeat(64);
  it("authenticates each socket independently and retires legacy address access", async () => {
    const clients = new Map([
      ["phone", secret],
      ["desktop", "b".repeat(64)],
    ]);
    const legacy = new Map([["127.0.0.1", "phone"]]);
    const gateway = createDesktopGateway({
      clients,
      legacy,
      active: () => [],
      upgradeDevice: async (id) => {
        if (id === "phone") legacy.clear();
      },
    });
    const port = await listen(gateway.server);
    const phone = new NodeHttp.Agent({ keepAlive: true, maxSockets: 1 });
    const desktop = new NodeHttp.Agent({ keepAlive: true, maxSockets: 1 });
    const call = (agent: NodeHttp.Agent | false, deviceKey?: string, discovery = secret) =>
      new Promise((resolve, reject) => {
        const req = NodeHttp.request(
          {
            host: "127.0.0.1",
            port,
            agent,
            method: deviceKey ? "HEAD" : "POST",
            path: deviceKey ? "/desktop/device" : "/desktop",
            headers: { authorization: "Bearer " + (deviceKey ?? "gateway-" + discovery) },
          },
          (res) => {
            res.resume();
            res.once("end", () => resolve(res.statusCode));
          },
        );
        req.on("error", reject);
        req.end();
      });
    try {
      expect(await call(false)).toBe(200);
      expect(await call(false, "f".repeat(32))).toBe(403);
      expect(await call(phone, secret.slice(0, 32))).toBe(204);
      expect(await call(false)).toBe(403);
      expect(await call(phone)).toBe(200);
      expect(await call(desktop, "b".repeat(32))).toBe(204);
      expect(await call(desktop)).toBe(403);
      expect(gateway.address("phone")).toBe("127.0.0.1");
      clients.delete("phone");
      gateway.disconnect("phone");
      await vi.waitFor(() => expect(gateway.connected("phone")).toBe(false));
      expect(await call(false, secret.slice(0, 32))).toBe(403);
      expect(await call(desktop, undefined, "b".repeat(64))).toBe(200);
    } finally {
      phone.destroy();
      desktop.destroy();
      gateway.close();
    }
  });
  it("disconnects only a revoked device and rejects its old discovery key", async () => {
    const ip = "127.0.0.1";
    const clients = new Map([[ip, secret]]);
    const gateway = createDesktopGateway({ clients, active: () => [] });
    const port = await listen(gateway.server);
    const agent = new NodeHttp.Agent({ keepAlive: true });
    const discover = () =>
      new Promise<number | undefined>((resolve, reject) => {
        const req = NodeHttp.request(
          {
            host: ip,
            port,
            agent,
            path: "/desktop",
            method: "POST",
            headers: { authorization: "Bearer gateway-" + secret },
          },
          (res) => {
            res.resume();
            res.once("end", () => resolve(res.statusCode));
          },
        );
        req.on("error", reject);
        req.end();
      });
    try {
      expect(await discover()).toBe(200);
      expect(gateway.connected(ip)).toBe(true);
      gateway.disconnect("127.0.0.2");
      expect(await discover()).toBe(200);
      clients.delete(ip);
      gateway.disconnect(ip);
      await vi.waitFor(() => expect(gateway.connected(ip)).toBe(false));
      expect(await discover()).toBe(403);
    } finally {
      agent.destroy();
      gateway.close();
    }
  });
  it("retries a missing interface and cancels retries at shutdown", () => {
    vi.useFakeTimers();
    try {
      const server = NodeHttp.createServer();
      const listen = vi.spyOn(server, "listen").mockReturnValue(server);
      const report = vi.fn();
      const stop = listenForGateway(server, "100.64.1.1", report);
      server.emit("error", Object.assign(new Error(), { code: "EADDRNOTAVAIL" }));
      expect(report).toHaveBeenCalledWith("EADDRNOTAVAIL");
      vi.advanceTimersByTime(5000);
      expect(listen).toHaveBeenCalledTimes(2);
      server.emit("listening");
      expect(report).toHaveBeenLastCalledWith(null);
      server.emit("error", Object.assign(new Error(), { code: "EADDRINUSE" }));
      stop();
      vi.advanceTimersByTime(5000);
      expect(listen).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it("limits redirects to provider media on signed assets", () => {
    const url = "https://github.com/user-attachments/assets/1a1842fb-6383-492f-873c-57aa0033fa6c";
    expect(allowMediaRedirect("/api/assets/token/icon", 302, url)).toBe(true);
    expect(allowMediaRedirect("/api/assets/token/icon", 302, "https://example.org/")).toBe(false);
    expect(allowMediaRedirect("/api/other", 302, url)).toBe(false);
  });
  it("rejects unknown socket paths", () =>
    expect(gatewaySocketPath("/api/preview-stream/ws/other")).toBe(false));
  it("permits distinct private LAN addresses without mixing network types", () => {
    expect(validGateway("192.168.2.12", "10.1.2.3", secret)).toBe(true);
    for (const ip of [
      "192.168.2.12",
      "100.64.1.2",
      "172.32.0.1",
      "0.0.0.0",
      "bluefin.local",
      "127.0.0.1",
    ]) {
      expect(validGateway("192.168.2.12", ip, secret)).toBe(false);
    }
  });
  it("requires two distinct tailnet addresses and a strong key format", () => {
    expect(validGateway("100.64.0.1", "100.127.0.2", secret)).toBe(true);
    expect(validGateway("0.0.0.0", "100.127.0.2", secret)).toBe(false);
    expect(validGateway("100.64.0.1", "100.128.0.2", secret)).toBe(false);
    expect(validGateway("100.64.0.1", "100.64.0.1", secret)).toBe(false);
    expect(validGateway("100.64.0.1", "100.64.0.2", "short")).toBe(false);
  });
  it("accepts direct HTTP and HTTPS endpoints and excludes nested gateways and credentials", () => {
    expect(gatewayOrigin("https://host.example/")?.protocol).toBe("https:");
    expect(gatewayOrigin("http://127.0.0.1:1234/desktop/one/")).toBeNull();
    expect(gatewayOrigin("http://user:pass@host/")).toBeNull();
    expect(gatewayOrigin("file:///")).toBeNull();
  });
  it("forwards conditional asset ranges and distinguishes iframe navigations from fetches", async () => {
    const host = NodeHttp.createServer((req, res) => {
      res.end(JSON.stringify(req.headers));
    });
    const origin = new URL("http://127.0.0.1:" + (await listen(host)));
    const gateway = createDesktopGateway({
      clients: new Map([["127.0.0.1", secret]]),
      active: () => [{ id: "one", origin, pair: async () => null }],
    });
    const port = await listen(gateway.server);
    const request = (headers: Record<string, string>, method = "GET") =>
      new Promise<Record<string, string>>((resolve, reject) => {
        const req = NodeHttp.request(
          {
            host: "127.0.0.1",
            port,
            path: "/desktop/one/api/assets/signed/app.html",
            headers,
            method,
          },
          (res) => {
            let body = "";
            res.on("data", (chunk) => {
              body += chunk;
            });
            res.on("end", () => {
              if (method === "OPTIONS")
                return resolve({ allowed: String(res.headers["access-control-allow-headers"]) });
              if (res.statusCode !== 200)
                return reject(new Error("Unexpected status " + res.statusCode));
              resolve(JSON.parse(body));
            });
          },
        );
        req.on("error", reject);
        req.end();
      });
    try {
      expect((await request({}, "OPTIONS")).allowed).toContain("if-range");
      const fetchHeaders = {
        origin: "t3code://app",
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "empty",
        range: "bytes=100-",
        "if-range": '"old"',
      };
      expect(await request(fetchHeaders)).toMatchObject(fetchHeaders);
      const frame = {
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "iframe",
        "sec-fetch-site": "cross-site",
      };
      expect(await request(frame)).toMatchObject(frame);
      expect(await request({})).toMatchObject({
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "empty",
      });
      expect((await request({ "sec-fetch-mode": "navigate" }))["sec-fetch-dest"]).toBe("empty");
    } finally {
      gateway.close();
      host.close();
    }
  });
  it("discovers only active forwards, protects pairing and relays both protocols", async () => {
    const host = NodeHttp.createServer((req, res) => {
      if (req.url === "/api/encoding") return res.end(req.headers["accept-encoding"]);
      res.setHeader("Access-Control-Expose-Headers", "x-host-header");
      if (req.url?.startsWith("/api/hooks/")) return res.end(JSON.stringify(req.headers));
      res.end(req.url + " " + req.headers.authorization);
    });
    host.on("upgrade", (req, socket) => {
      if (req.url === "/api/preview/tunnel?probe")
        return socket.end(
          "HTTP/1.1 404 Not Found\r\nx-t3-tunnel-port-refused: 1\r\nx-private: secret\r\nContent-Length: 0\r\n\r\n",
        );
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n" +
          req.url,
      );
    });
    const localPort = await listen(host);
    const active = ["one", "two"].map((id) => ({
      id,
      origin: new URL("http://127.0.0.1:" + localPort),
      pair: async () => "pair-" + id,
    }));
    const gateway = createDesktopGateway({
      clients: new Map([
        ["127.0.0.1", secret],
        ["127.0.0.2", "b".repeat(64)],
      ]),
      active: () => active,
    });
    const port = await listen(gateway.server);
    const agent = new NodeHttp.Agent({ keepAlive: true, maxSockets: 1 });
    const ports: (number | undefined)[] = [];
    gateway.server.on("request", (req) => ports.push(req.socket.remotePort));
    const counts: number[] = [];
    gateway.server.on("request", (req) => counts.push(req.socket.listenerCount("close")));
    const send = (path: string, token: string, method = "POST", localAddress = "127.0.0.1") =>
      new Promise<string>((resolve, reject) => {
        const req = NodeHttp.request(
          {
            host: "127.0.0.1",
            port,
            path,
            method,
            localAddress,
            agent,
            headers: {
              authorization: "Bearer " + token,
              "accept-encoding": "gzip, br",
              "x-custom-signature": "signed",
              "x-forwarded-for": "fake",
              connection: "keep-alive, x-hop",
              "x-hop": "private",
            },
          },
          (res) => {
            if (path.endsWith("/.well-known/t3/environment")) {
              resolve(JSON.stringify(res.headers));
              res.resume();
              return;
            }
            let body = "";
            res.on("data", (chunk) => {
              body += chunk;
            });
            res.on("end", () => resolve(res.statusCode + " " + body));
          },
        );
        req.on("error", reject);
        req.end();
      });
    try {
      expect(await send("/desktop", "gateway-" + secret, "POST", "127.0.0.2")).toBe("403 ");
      expect(await send("/desktop", "gateway-" + "b".repeat(64), "POST", "127.0.0.2")).toBe(
        '200 ["one","two"]',
      );
      expect(await send("/desktop", "gateway-" + secret, "POST", "127.0.0.3")).toBe("403 ");
      expect(await send("/desktop", "", "OPTIONS")).toBe("204 ");
      expect(await send("/desktop", "wrong")).toBe("403 ");
      expect(await send("/desktop", "gateway-" + secret)).toBe('200 ["one","two"]');
      expect(await send("/desktop/two/pair", "wrong")).toBe("403 ");
      expect(await send("/desktop/two/pair", "gateway-" + secret)).toBe('200 "pair-two"');
      expect(await send("/desktop/two/api/auth/session", "phone", "GET")).toBe(
        "200 /api/auth/session Bearer phone",
      );
      expect(await send("/desktop/one/oauth/token", "phone")).toBe("200 /oauth/token Bearer phone");
      const descriptor = JSON.parse(
        await send("/desktop/one/.well-known/t3/environment", "phone", "GET"),
      );
      expect(descriptor["access-control-expose-headers"]).toContain("x-host-header");
      expect(descriptor["access-control-expose-headers"]).toContain("x-t3-gateway-origin");
      expect(descriptor["x-t3-gateway-origin"]).toBe(active[0]!.origin.origin);
      const hook = JSON.parse(
        (await send("/desktop/one/api/hooks/task/token?event=push", "phone")).slice(4),
      );
      expect(hook["x-custom-signature"]).toBe("signed");
      expect(hook["x-forwarded-for"]).toBeUndefined();
      expect(hook["x-hop"]).toBeUndefined();
      for (let i = 0; i < 15; i++) await send("/desktop/one/api/auth/session", "phone", "GET");
      expect(new Set(ports.slice(-15)).size).toBe(1);
      expect(new Set(counts.slice(-15)).size).toBe(1);
      expect(await send("/desktop/one/api/encoding", "phone", "GET")).toBe("200 gzip, br");
      const deviceStatus = (origin: string) =>
        new Promise<number | undefined>((resolve, reject) => {
          NodeHttp.get(
            {
              host: "127.0.0.1",
              port,
              path: "/desktop/one/api/device-hub/frame?wsTicket=test",
              headers: { origin, "sec-fetch-site": "same-origin" },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode);
            },
          ).on("error", reject);
        });
      expect(await deviceStatus("http://127.0.0.1:" + port)).toBe(200);
      expect(await deviceStatus("null")).toBe(403);
      const refusal = await new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
        NodeHttp.get(
          {
            host: "127.0.0.1",
            port,
            path: "/desktop/two/api/preview/tunnel?probe",
            headers: { connection: "Upgrade", upgrade: "websocket" },
          },
          resolve,
        ).on("error", reject);
      });
      refusal.resume();
      expect(refusal.statusCode).toBe(404);
      expect(refusal.headers["x-t3-tunnel-port-refused"]).toBe("1");
      expect(refusal.headers["x-private"]).toBeUndefined();
      expect(await send("/desktop/one/other", "phone")).toBe("404 ");
      for (const path of [
        "/ws",
        "/ws/voice",
        "/api/preview/tunnel",
        "/api/preview-stream/ws",
        "/api/device-hub/api/devices/ws",
        "/api/device-hub/vendor/serve-sim/helper/ws",
        "/api/device-hub/vendor/serve-emu/ws",
      ]) {
        const upgraded = await new Promise<string>((resolve, reject) => {
          const req = NodeHttp.request({
            host: "127.0.0.1",
            port,
            path: "/desktop/two" + path + "?ticket=test",
            headers: {
              upgrade: "websocket",
              connection: "Upgrade",
              ...(path.startsWith("/api/device-hub/")
                ? { origin: "http://127.0.0.1:" + port, "sec-fetch-site": "same-origin" }
                : {}),
            },
          });
          req.on("error", reject);
          req.on("upgrade", (_, socket, head) => {
            const finish = (data: Buffer) => {
              resolve(data.toString());
              socket.destroy();
            };
            if (head.length) finish(head);
            else socket.once("data", finish);
          });
          req.end();
        });
        expect(upgraded).toBe(path + "?ticket=test");
      }
      await new Promise<void>((resolve, reject) => {
        const request = NodeHttp.request({
          host: "127.0.0.1",
          port,
          path: "/desktop/two/ws",
          headers: { upgrade: "websocket", connection: "Upgrade" },
        });
        request.on("error", reject);
        request.on("upgrade", (_, socket) => {
          socket.on("close", () => resolve());
          socket.resume();
          active.pop();
          gateway.reconcile();
        });
        request.end();
      });
      expect(await send("/desktop/two/api/auth/session", "phone", "GET")).toBe("503 ");
    } finally {
      agent.destroy();
      gateway.close();
      host.close();
    }
  });
});
