import { isGatewayLanHost } from "@t3tools/shared/hostClassification";
import { SPEECH_STREAM_PATH } from "@t3tools/contracts/speech";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Preserve raw HTTP upgrade bytes and socket backpressure.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Relay TLS upgrades without terminating the upstream protocol.
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Compare the gateway credential in constant time.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node passes Duplex sockets to the upgrade event.
import type * as NodeStream from "node:stream";
export interface Forward {
  readonly id: string;
  readonly origin: URL;
  readonly pair: () => Promise<string | null>;
}

export function validGateway(host: string, client: string, secret: string) {
  const tail = (ip: string) =>
    NodeNet.isIPv4(ip) && ip.startsWith("100.") && (Number(ip.split(".")[1]) & 192) === 64;
  return (
    ((tail(host) && tail(client)) ||
      (NodeNet.isIPv4(host) &&
        NodeNet.isIPv4(client) &&
        isGatewayLanHost(host) &&
        isGatewayLanHost(client))) &&
    client !== host &&
    /^[a-f0-9]{64}$/.test(secret)
  );
}

// Routes come only from the authenticated local renderer. A downstream device can
// select an environment id, never the upstream address or a desktop session token.
export function gatewayOrigin(base: string) {
  const url = URL.parse(base);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    return null;
  return url;
}

function transport(origin: URL) {
  return origin.protocol === "https:" ? NodeHttps : NodeHttp;
}

const socketPaths = new Set([
  "/ws",
  SPEECH_STREAM_PATH,
  "/api/preview/tunnel",
  "/api/preview-stream/ws",
  "/api/device-hub/api/devices/ws",
  "/api/device-hub/vendor/serve-sim/helper/ws",
  "/api/device-hub/vendor/serve-emu/ws",
]);

export function gatewaySocketPath(path: string) {
  return socketPaths.has(path.split("?", 1)[0]!);
}

export function allowMediaRedirect(
  path: string,
  status: number | undefined,
  location: string | undefined,
) {
  if (status !== 302 || !location || !/^\/api\/assets\/[^/?]+\/[^/?]+(?:\?|$)/.test(path))
    return false;
  const url = URL.parse(location);
  return (
    url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    sourceControlClients.mediaUrl(location)?.fetchUrl === location
  );
}

export function listenForGateway(
  server: NodeHttp.Server,
  host: string,
  report: (code: string | null) => void,
) {
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const bind = () => {
    if (!stopped) server.listen(47338, host);
  };
  server.on("listening", () => report(null));
  server.on("error", (error: NodeJS.ErrnoException) => {
    if (stopped) return;
    report(error.code ?? "UNKNOWN");
    if (error.code === "EADDRNOTAVAIL" || error.code === "EADDRINUSE") {
      // oxlint-disable-next-line effecttsgo/global-timers -- Retry this Node listener only until its owning scope closes.
      retry = setTimeout(bind, 5000);
    }
  });
  bind();
  return () => {
    stopped = true;
    clearTimeout(retry);
  };
}

export function createDesktopGateway(options: {
  tls?: NodeHttps.ServerOptions;
  clients: ReadonlyMap<string, string>;
  active: () => readonly Forward[];
  legacy?: ReadonlyMap<string, string>;
  upgradeDevice?: (id: string) => Promise<void>;
}) {
  const sockets = new Set<NodeNet.Socket>();
  const authenticated = new WeakMap<NodeNet.Socket, string>();
  const admitted = new Map<NodeNet.Socket, string>();
  const connected = new Map<NodeNet.Socket, string>();
  const legacyId = (socket: NodeNet.Socket) =>
    options.legacy ? options.legacy.get(socket.remoteAddress ?? "") : socket.remoteAddress;
  const identity = (socket: NodeNet.Socket) => authenticated.get(socket) ?? legacyId(socket);
  function admit(socket: NodeNet.Socket) {
    const id = identity(socket);
    if (!id) return;
    if (!admitted.has(socket)) socket.once("close", () => admitted.delete(socket));
    admitted.set(socket, id);
  }
  const markConnected = (req: NodeHttp.IncomingMessage) => {
    const id = identity(req.socket);
    if (!id || connected.has(req.socket)) return;
    connected.set(req.socket, id);
    req.socket.once("close", () => connected.delete(req.socket));
  };
  const authenticate = async (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => {
    const supplied = Buffer.from(req.headers.authorization ?? "");
    if (
      options.upgradeDevice &&
      !req.headers.origin &&
      !req.headers["sec-fetch-site"] &&
      !admitted.has(req.socket)
    ) {
      for (const [id, secret] of options.clients) {
        const expected = Buffer.from("Bearer " + secret.slice(0, 32));
        if (supplied.length !== expected.length || !NodeCrypto.timingSafeEqual(supplied, expected))
          continue;
        await options.upgradeDevice(id);
        if (req.socket.destroyed || options.clients.get(id) !== secret) break;
        authenticated.set(req.socket, id);
        admit(req.socket);
        markConnected(req);
        res.writeHead(204).end();
        return;
      }
    }
    res.writeHead(403, { connection: "close" }).end();
  };
  const find = (id: string) => options.active().find((entry) => entry.id === id);
  function allowed(req: NodeHttp.IncomingMessage) {
    const origin = req.headers.origin;
    const sameOrigin =
      origin === (options.tls ? "https://" : "http://") + req.headers.host ||
      (/^127\.0\.0\.1:\d+$/.test(req.headers.host ?? "") &&
        origin === "http://" + req.headers.host);
    // A signed iframe navigation has no Origin, but Chromium sends Sec-Fetch-Site.
    const assetFrame =
      req.method === "GET" &&
      origin === undefined &&
      req.headers["sec-fetch-mode"] === "navigate" &&
      req.headers["sec-fetch-dest"] === "iframe" &&
      /^\/desktop\/[\w-]{1,128}\/api\/assets\/[^/?]+\/[^/?]+(?:\?|$)/.test(req.url ?? "");
    const deviceViewer =
      /^\/desktop\/[\w-]+\/api\/device-hub\//.test(req.url ?? "") &&
      (sameOrigin || (!origin && req.headers["sec-fetch-site"] === "same-origin"));
    return (
      options.clients.has(identity(req.socket) ?? "") &&
      (assetFrame ||
        deviceViewer ||
        origin === "t3code://app" ||
        origin === "t3code-dev://app" ||
        (!req.headers["sec-fetch-site"] && (!origin || sameOrigin)))
    );
  }
  const authorized = (req: NodeHttp.IncomingMessage) => {
    const secret = options.clients.get(identity(req.socket) ?? "");
    if (!secret) return false;
    const value = Buffer.from(req.headers.authorization ?? "");
    const expected = Buffer.from("Bearer gateway-" + secret);
    return value.length === expected.length && NodeCrypto.timingSafeEqual(value, expected);
  };
  const route = /^\/desktop\/([\w-]{1,128})(\/.*)$/;
  type ForwardStream = NodeStream.Duplex | NodeHttp.ServerResponse;
  const forwards = new Map<ForwardStream, Forward>();
  const track = (socket: ForwardStream, entry: Forward) => {
    forwards.set(socket, entry);
    socket.once("close", () => forwards.delete(socket));
  };
  const server: NodeHttp.Server = options.tls
    ? NodeHttps.createServer(options.tls)
    : NodeHttp.createServer();
  server.on("request", (req, res) => {
    const fail = (code: number) => {
      if (!res.headersSent) res.writeHead(code);
      res.end();
    };
    const handle = async () => {
      if (req.method === "HEAD" && req.url === "/desktop/device") return authenticate(req, res);
      if (!allowed(req)) return fail(403);
      admit(req.socket);
      // Never reflect an arbitrary web origin.
      res.setHeader(
        "Access-Control-Allow-Origin",
        req.headers.origin === "t3code-dev://app" ? "t3code-dev://app" : "t3code://app",
      );
      const exposed = "etag, content-range, x-t3-gateway-origin";
      res.setHeader("Access-Control-Expose-Headers", exposed);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      if (req.method === "OPTIONS") {
        res.setHeader(
          "Access-Control-Allow-Methods",
          "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS",
        );
        res.setHeader(
          "Access-Control-Allow-Headers",
          "authorization, dpop, b3, traceparent, content-type, content-encoding, range, if-range, if-none-match, if-modified-since, x-t3-orchestration-protocol",
        );
        res.writeHead(204).end();
        return;
      }
      const path = req.url ?? "";
      if (path === "/desktop" || /^\/desktop\/[\w-]+\/pair$/.test(path)) {
        if (req.method !== "POST" || !authorized(req)) return fail(403);
        markConnected(req);
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Content-Type", "application/json");
        if (path === "/desktop") {
          res.end(JSON.stringify(options.active().map((entry) => entry.id)));
          return;
        }
        const entry = find(path.split("/")[2]!);
        if (!entry) return fail(404);
        const credential = await entry.pair();
        if (!authorized(req) || !credential || find(entry.id)?.origin.href !== entry.origin.href)
          return fail(503);
        res.end(JSON.stringify(credential));
        return;
      }
      const match = route.exec(path);
      if (!match || !/^\/(?:api\/|oauth\/token$|\.well-known\/t3\/environment$)/.test(match[2]!))
        return fail(404);
      const entry = find(match[1]!);
      if (!entry) return fail(503);
      track(res, entry);
      const upstream = transport(entry.origin).request(
        entry.origin,
        {
          method: req.method,
          path: match[2]!,
          headers: forwardHeaders(req, false, match[2]!),
          agent: false,
        },
        (reply) => {
          const connectionTokens =
            reply.headers.connection
              ?.toLowerCase()
              .split(",")
              .map((name) => name.trim()) ?? [];
          for (const name of [
            "connection",
            "keep-alive",
            "proxy-authenticate",
            "proxy-authorization",
            "proxy-connection",
            "te",
            "trailer",
            "transfer-encoding",
            "upgrade",
            ...connectionTokens,
          ])
            delete reply.headers[name];
          const upstreamExposed = reply.headers["access-control-expose-headers"];
          if (upstreamExposed)
            reply.headers["access-control-expose-headers"] = upstreamExposed + ", " + exposed;
          delete reply.headers["set-cookie"];
          delete reply.headers["x-t3-gateway-origin"];
          if (match[2] === "/.well-known/t3/environment")
            reply.headers["x-t3-gateway-origin"] = entry.origin.origin;
          if (!allowMediaRedirect(match[2]!, reply.statusCode, reply.headers.location))
            delete reply.headers.location;
          delete reply.headers["access-control-allow-origin"];
          delete reply.headers["access-control-allow-credentials"];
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
      !gatewaySocketPath(match[2]!) ||
      req.headers.upgrade?.toLowerCase() !== "websocket"
    ) {
      socket.destroy();
      return;
    }
    admit(req.socket);
    socket.on("error", () => socket.destroy());
    const entry = find(match[1]!);
    try {
      if (!entry || socket.destroyed) return socket.destroy();
      track(socket, entry);
      const upstream = transport(entry.origin).request(entry.origin, {
        path: match[2]!,
        headers: forwardHeaders(req, true),
        agent: false,
      });
      socket.on("close", () => upstream.destroy());
      upstream.on("error", () => socket.destroy());
      upstream.on("response", (reply) => {
        reply.destroy();
        const status = reply.statusCode;
        if (
          match[2]!.split("?")[0] === "/api/preview/tunnel" &&
          (status === 403 || status === 404) &&
          reply.headers["x-t3-tunnel-port-refused"] === "1"
        ) {
          socket.end(
            "HTTP/1.1 " +
              status +
              " " +
              NodeHttp.STATUS_CODES[status] +
              "\r\nConnection: close\r\nContent-Length: 0\r\nx-t3-tunnel-port-refused: 1\r\n\r\n",
          );
          return;
        }
        socket.destroy();
      });
      upstream.on("upgrade", (reply, peer, pending) => {
        if (socket.destroyed) {
          peer.destroy();
          return;
        }
        peer.on("error", () => socket.destroy());
        peer.on("close", () => socket.destroy());
        socket.on("close", () => peer.destroy());
        markConnected(req);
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
    } catch {
      socket.destroy();
    }
  });
  return {
    server,
    connected: (ip: string) => Array.from(connected.values()).includes(ip),
    address: (id: string) =>
      Array.from(connected)
        .reverse()
        .find(([, device]) => device === id)?.[0].remoteAddress,
    disconnect: (id: string) => {
      for (const [socket, device] of admitted) if (device === id) socket.destroy();
    },
    reconcile: () => {
      for (const [socket, entry] of forwards) {
        if (find(entry.id)?.origin.href !== entry.origin.href) socket.destroy();
      }
    },
    close: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

function forwardHeaders(req: NodeHttp.IncomingMessage, upgrade: boolean, path = "") {
  // Webhook senders choose their signature and event header names. Keep delivery
  // metadata on this route only and never pass client-supplied proxy identity.
  const webhook = req.method === "POST" && /^\/api\/hooks\/[^/?]+\/[^/?]+(?:\?|$)/.test(path);
  const hopHeaders = new Set(
    req.headers.connection
      ?.toLowerCase()
      .split(",")
      .map((name) => name.trim()),
  );

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (
      typeof value === "string" &&
      !hopHeaders.has(key) &&
      (webhook
        ? !/^(?:host$|connection$|keep-alive$|te$|trailer$|transfer-encoding$|upgrade$|cookie$|origin$|referer$|expect$|forwarded$|via$|proxy-|x-forwarded-|x-real-ip$|x-t3-|sec-)/i.test(
            key,
          )
        : /^(authorization|dpop|accept|accept-encoding|content-type|content-encoding|content-length|range|if-range|if-none-match|if-modified-since|x-t3-orchestration-protocol|user-agent|sec-websocket-.*)$/i.test(
            key,
          ))
    )
      headers[key] = value;
  }
  if (path.startsWith("/api/assets/")) {
    // Older hosts assume missing fetch metadata means an iframe navigation.
    // Require both signals before allowing a document proof through the gateway.
    for (const name of ["origin", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-site"]) {
      const value = req.headers[name];
      if (typeof value === "string" && !hopHeaders.has(name)) headers[name] = value;
    }
    headers["sec-fetch-mode"] ??= "cors";
    headers["sec-fetch-dest"] ??= "empty";
    if (req.headers.origin !== undefined && !headers.origin) headers["sec-fetch-mode"] = "cors";
  }
  if (upgrade) {
    headers.connection = "Upgrade";
    headers.upgrade = "websocket";
  }
  return headers;
}
