// oxlint-disable-next-line effecttsgo/node-builtin-import -- Preserve raw HTTP upgrade bytes and socket backpressure.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Compare the gateway credential in constant time.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node passes Duplex sockets to the upgrade event.
import type * as NodeStream from "node:stream";
export interface Forward {
  readonly localPort: number;
}

export function validGateway(host: string, phone: string, secret: string) {
  const tail = (ip: string) =>
    NodeNet.isIPv4(ip) && ip.startsWith("100.") && (Number(ip.split(".")[1]) & 192) === 64;
  return tail(host) && tail(phone) && phone !== host && /^[a-f0-9]{64}$/.test(secret);
}

// No desktop credentials cross this boundary. Each remote T3 server authenticates its own
// HTTP requests and socket upgrades. Only discovery and issuing a new code use the gateway key.
export function createDesktopGateway<T extends Forward>(options: {
  phone: string;
  secret: string;
  active: () => readonly T[];
  identify: (entry: T) => Promise<string>;
  pair: (entry: T) => Promise<string | null>;
}) {
  const ids = new WeakMap<T, string>();
  const sockets = new Set<NodeStream.Duplex>();
  // A cold phone reconnect can ask for dozens of routes at once.
  const pending = new WeakMap<T, Promise<string>>();
  const identify = async (entry: T) => {
    const known = ids.get(entry);
    if (known) return known;
    let probe = pending.get(entry);
    if (!probe) {
      probe = options.identify(entry).finally(() => pending.delete(entry));
      pending.set(entry, probe);
    }
    const id = await probe;
    if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id)) return;
    ids.set(entry, id);
    return id;
  };
  const find = async (id: string) => {
    let match = options.active().find((entry) => ids.get(entry) === id);
    if (!match) {
      await Promise.allSettled(options.active().map(identify));
      match = options.active().find((entry) => ids.get(entry) === id);
    }
    return match;
  };
  function allowed(req: NodeHttp.IncomingMessage) {
    return (
      req.socket.remoteAddress === options.phone &&
      !req.headers["sec-fetch-site"] &&
      (!req.headers.origin || req.headers.origin === "http://" + req.headers.host)
    );
  }
  const authorized = (req: NodeHttp.IncomingMessage) => {
    const value = Buffer.from(req.headers.authorization ?? "");
    const expected = Buffer.from("Bearer gateway-" + options.secret);
    return value.length === expected.length && NodeCrypto.timingSafeEqual(value, expected);
  };
  const route = /^\/desktop\/([\w-]{1,128})(\/.*)$/;
  const server = NodeHttp.createServer((req, res) => {
    const fail = (code: number) => {
      if (!res.headersSent) res.writeHead(code);
      res.end();
    };
    const handle = async () => {
      if (!allowed(req)) return fail(403);
      const path = req.url ?? "";
      if (path === "/desktop" || /^\/desktop\/[\w-]+\/pair$/.test(path)) {
        if (req.method !== "POST" || !authorized(req)) return fail(403);
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Content-Type", "application/json");
        if (path === "/desktop") {
          const results = await Promise.allSettled(options.active().map(identify));
          res.end(
            JSON.stringify([
              ...new Set(
                results.flatMap((r) => (r.status === "fulfilled" && r.value ? [r.value] : [])),
              ),
            ]),
          );
          return;
        }
        const entry = await find(path.split("/")[2]!);
        if (!entry) return fail(404);
        const credential = await options.pair(entry);
        if (!credential || !options.active().includes(entry)) return fail(503);
        res.end(JSON.stringify(credential));
        return;
      }
      const match = route.exec(path);
      if (!match || !/^\/(?:api\/|oauth\/token$|\.well-known\/t3\/environment$)/.test(match[2]!))
        return fail(404);
      const entry = await find(match[1]!);
      if (!entry) return fail(503);
      const upstream = NodeHttp.request(
        {
          host: "127.0.0.1",
          port: entry.localPort,
          method: req.method,
          path: match[2]!,
          headers: forwardHeaders(req, false),
          agent: false,
        },
        (reply) => {
          delete reply.headers["set-cookie"];
          delete reply.headers.location;
          res.writeHead(reply.statusCode ?? 502, reply.headers);
          reply.on("error", () => res.destroy()).pipe(res);
        },
      );
      upstream.on("error", () => fail(502));
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
    };
    void handle().catch(() => fail(502));
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (req, socket, head) => {
    const match = route.exec(req.url ?? "");
    if (
      !allowed(req) ||
      !match ||
      !/^\/ws(?:\?|$)/.test(match[2]!) ||
      req.headers.upgrade?.toLowerCase() !== "websocket"
    ) {
      socket.destroy();
      return;
    }
    socket.on("error", () => socket.destroy());
    void find(match[1]!)
      .then((entry) => {
        if (!entry || socket.destroyed) return socket.destroy();
        const upstream = NodeHttp.request({
          host: "127.0.0.1",
          port: entry.localPort,
          path: match[2]!,
          headers: forwardHeaders(req, true),
          agent: false,
        });
        socket.on("close", () => upstream.destroy());
        upstream.on("error", () => socket.destroy());
        upstream.on("response", (reply) => {
          reply.destroy();
          socket.destroy();
        });
        upstream.on("upgrade", (reply, peer, pending) => {
          peer.on("error", () => socket.destroy());
          peer.on("close", () => socket.destroy());
          socket.on("close", () => peer.destroy());
          socket.write("HTTP/1.1 101 Switching Protocols\r\n");
          for (const [key, value] of Object.entries(reply.headers)) {
            if (/^(connection|upgrade|sec-websocket-.*)$/i.test(key))
              socket.write(key + ": " + value + "\r\n");
          }
          socket.write("\r\n");
          if (pending.length) socket.write(pending);
          if (head.length) peer.write(head);
          socket.pipe(peer);
          peer.pipe(socket);
        });
        upstream.end();
      })
      .catch(() => socket.destroy());
  });
  return {
    server,
    close: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

function forwardHeaders(req: NodeHttp.IncomingMessage, upgrade: boolean) {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (
      typeof value === "string" &&
      /^(authorization|accept|content-type|content-length|range|if-none-match|user-agent|sec-websocket-.*)$/i.test(
        key,
      )
    )
      headers[key] = value;
  }
  if (upgrade) {
    headers.connection = "Upgrade";
    headers.upgrade = "websocket";
  }
  return headers;
}
