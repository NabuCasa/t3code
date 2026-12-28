// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test the actual HTTP and WebSocket wire protocol.
import * as NodeHttp from "node:http";
import { describe, expect, it } from "vite-plus/test";
import { createDesktopGateway, validGateway, gatewayOrigin } from "./DesktopGateway.ts";

async function listen(server: NodeHttp.Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing port");
  return addr.port;
}

describe("Desktop gateway", () => {
  const secret = "a".repeat(64);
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
  it("discovers only active forwards, protects pairing and relays both protocols", async () => {
    const host = NodeHttp.createServer((req, res) =>
      res.end(req.url + " " + req.headers.authorization),
    );
    host.on("upgrade", (req, socket) => {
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
    const send = (path: string, token: string, method = "POST", localAddress = "127.0.0.1") =>
      new Promise<string>((resolve, reject) => {
        const req = NodeHttp.request(
          {
            host: "127.0.0.1",
            port,
            path,
            method,
            localAddress,
            headers: { authorization: "Bearer " + token },
          },
          (res) => {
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
      expect(await send("/desktop/one/other", "phone")).toBe("404 ");
      const upgraded = await new Promise<string>((resolve, reject) => {
        const req = NodeHttp.request({
          host: "127.0.0.1",
          port,
          path: "/desktop/two/ws?ticket=test",
          headers: { upgrade: "websocket", connection: "Upgrade" },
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
      expect(upgraded).toBe("/ws?ticket=test");
      active.pop();
      expect(await send("/desktop/two/api/auth/session", "phone", "GET")).toBe("503 ");
    } finally {
      gateway.close();
      host.close();
    }
  });
});
