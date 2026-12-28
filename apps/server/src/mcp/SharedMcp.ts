// oxlint-disable effecttsgo/node-builtin-import -- Reverse HTTP/2 over a local Unix stream. Neither side opens a TCP port.
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeFSP from "node:fs/promises";
import * as NodeStream from "node:stream";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";
import { agentTools } from "./resolveAgentTools.ts";
import { type DesktopGrant } from "@t3tools/contracts/ipc";
import { McpServerName } from "@t3tools/contracts/agentTools";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

export type Grant = DesktopGrant;
export interface Channel {
  names: string[];
  releaseProvider: (provider: string) => void;
  handle: (request: Request) => Promise<Response>;
  dispose: () => Promise<void>;
}
export interface Host {
  identity: string | undefined;
  list: (saved?: Grant[]) => Promise<Grant[]>;
  open: (grants: Grant[]) => Promise<Channel>;
}

let guest: { session: NodeHttp2.ClientHttp2Session; identity: string; names: string[] } | undefined;
export function sharedNames() {
  return guest?.names ?? [];
}

const providerKey = (provider: string) =>
  NodeCrypto.createHash("sha256").update(provider).digest("hex");
// A control path with a slash cannot collide with an approved server name.
const releasePath = "/provider/release";
export function releaseProvider(provider: string) {
  const session = guest?.session;
  if (!session || session.destroyed || session.closed) return;
  try {
    const stream = session.request({
      ":method": "DELETE",
      ":path": releasePath,
      "x-provider": providerKey(provider),
    });
    stream
      .on("error", () => stream.destroy())
      .end()
      .resume();
  } catch {
    // A closing pipe disposes all its children.
  }
}

const decodeNames = Schema.decodeUnknownSync(
  Schema.Struct({
    identity: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
    names: Schema.Array(Schema.Union([McpServerName, Schema.Literal("t3-code")])),
  }),
);
export const forwardShared = Effect.fn("SharedMcp.forward")(function* (
  destination: string,
  provider: string,
  method: string,
  headers: Record<string, string>,
  body: Uint8Array | undefined,
  revoked: AbortSignal | undefined,
) {
  const current = guest;
  // Old agent configurations must never follow a new desktop after reconnect.
  const name = destination.slice(65);
  if (!current || !destination.startsWith(current.identity + ".") || !current.names.includes(name))
    return HttpServerResponse.empty({ status: 404 });
  const request = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        revoked?.throwIfAborted();
        return current.session.request(
          {
            ...headers,
            ":method": method,
            ":path": "/" + name,
            "x-provider": providerKey(provider),
          },
          revoked ? { signal: revoked } : {},
        );
      },
      catch: () => ({ _tag: "Disconnected" as const }),
    }),
    (r) =>
      Effect.sync(() => {
        r.destroy();
      }),
  );
  request.on("error", () => request.destroy());
  const [response] = yield* Effect.tryPromise({
    try: async () => {
      // A graceful HTTP/2 reset can close a stream without an error or headers.
      const closed = new AbortController();
      request.once("close", () => closed.abort());
      if (request.closed || request.destroyed) closed.abort();
      const ready = NodeEvents.EventEmitter.once(request, "response", {
        signal: revoked ? AbortSignal.any([revoked, closed.signal]) : closed.signal,
      });
      request.end(body);
      return await ready;
    },
    catch: () => ({ _tag: "Disconnected" as const }),
  });
  const output: Record<string, string> = { "cache-control": "no-store, no-transform" };
  for (const [key, value] of Object.entries(response))
    if (typeof value === "string" && (key === "content-type" || key.startsWith("mcp-")))
      output[key] = value;
  const status = Number(response[":status"]);
  if (status === 204 || status === 205)
    return HttpServerResponse.empty({ status, headers: output });
  return HttpServerResponse.stream(
    Stream.fromAsyncIterable(request, (error) => error),
    {
      status,
      headers: output,
      ...(output["content-type"] ? { contentType: output["content-type"] } : {}),
    },
  );
});

async function acceptGuest(socket: NodeNet.Socket, changed?: () => void) {
  const session = NodeHttp2.connect("http://localhost", { createConnection: () => socket });
  session
    .on("error", () => session.destroy())
    .once("close", () => {
      if (guest?.session === session) {
        guest = undefined;
        changed?.();
      }
    });
  const req = session.request({ ":path": "/names" });
  req.end();
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 65536) throw new Error("Invalid grant list");
  }
  const { identity, names } = decodeNames(JSON.parse(body));
  if (session.destroyed) return;
  // Do not let two desktops displace each other on every reconnect timer.
  if (guest && !guest.session.destroyed) {
    session.destroy();
    return;
  }
  guest = { session, identity, names: [...names] };
  changed?.();
  const ack = session.request({ ":path": "/ready" });
  ack
    .on("error", () => session.destroy())
    .end()
    .resume();
}

async function serve(
  channel: Channel,
  stream: NodeHttp2.ServerHttp2Stream,
  h: NodeHttp2.IncomingHttpHeaders,
) {
  const name = h[":path"]?.slice(1);
  const provider = h["x-provider"];
  const method = h[":method"];
  if (
    method === "DELETE" &&
    h[":path"] === releasePath &&
    typeof provider === "string" &&
    /^[a-f0-9]{64}$/u.test(provider)
  ) {
    channel.releaseProvider("Bearer " + provider);
    stream.respond({ ":status": 204 });
    stream.end();
    return;
  }
  if (
    !name ||
    !channel.names.includes(name) ||
    typeof provider !== "string" ||
    !/^[a-f0-9]{64}$/u.test(provider) ||
    !method ||
    !["GET", "DELETE", "POST"].includes(method)
  ) {
    stream.respond({ ":status": 404 });
    stream.end();
    return;
  }
  const abort = new AbortController();
  stream.once("close", () => abort.abort());
  const headers = new Headers({ authorization: "Bearer " + provider });
  for (const [key, value] of Object.entries(h))
    if (
      typeof value === "string" &&
      (["accept", "content-type", "last-event-id"].includes(key) || key.startsWith("mcp-"))
    )
      headers.set(key, value);
  const response = await channel.handle(
    new Request("http://localhost/mcp/up/" + name, {
      headers,
      method,
      signal: abort.signal,
      ...(method === "POST"
        ? { body: NodeStream.Readable.toWeb(stream) as ReadableStream<Uint8Array>, duplex: "half" }
        : {}),
    }),
  );
  if (stream.destroyed) {
    await response.body?.cancel();
    return;
  }
  stream.respond({ ":status": response.status, ...Object.fromEntries(response.headers) });
  if (!response.body) {
    stream.end();
    return;
  }
  for await (const chunk of response.body)
    if (!stream.write(chunk))
      await NodeEvents.EventEmitter.once(stream, "drain", { signal: abort.signal });
  stream.end();
}

async function acceptHost(
  socket: NodeNet.Socket,
  host: Host,
  pending: Map<string, Promise<boolean>>,
) {
  // Only Desktop writes this preface. The guest pipe isn't connected until after the acknowledgement.
  socket.setTimeout(10000, () => socket.destroy());
  let data = "";
  while (!data.endsWith("\n")) {
    const [chunk] = await NodeEvents.EventEmitter.once(socket, "data");
    socket.pause();
    data += chunk;
    if (data.length > 65536) throw new Error("Invalid preface");
    if (!data.endsWith("\n")) socket.resume();
  }
  const message = JSON.parse(data);
  if (message.list === true) {
    socket.end(JSON.stringify(await host.list(message.saved)) + "\n");
    return;
  }
  // Desktop waits on a separate control socket because the first one now carries raw HTTP/2.
  if (typeof message.waitFor === "string") {
    const ready = pending.get(message.waitFor);
    pending.delete(message.waitFor);
    socket.end((await ready) ? "ready\n" : "closed\n");
    return;
  }
  if (!host.identity) throw new Error("Desktop identity unavailable");
  const channel = await host.open(message.grants);
  if (socket.destroyed) {
    await channel.dispose();
    return;
  }
  const ack = Promise.withResolvers<boolean>();
  const id = message.id;
  if (typeof id === "string") pending.set(id, ack.promise);
  socket.setTimeout(0);
  socket.once("close", () => {
    if (pending.get(id) === ack.promise) pending.delete(id);
    ack.resolve(false);
    void channel.dispose();
  });
  socket.write("ok\n");
  const session = NodeHttp2.performServerHandshake(socket, {
    settings: { maxConcurrentStreams: 64 },
  });
  session.on("error", () => session.destroy());
  session.on("stream", (stream, h) => {
    stream.on("error", () => stream.destroy());
    if (h["x-provider"] === undefined && h[":path"] === "/names") {
      stream.end(JSON.stringify({ identity: host.identity, names: channel.names }));
      return;
    }
    if (h["x-provider"] === undefined && h[":path"] === "/ready") {
      ack.resolve(true);
      stream.end();
      return;
    }
    void serve(channel, stream, h).catch(() => stream.destroy());
  });
  socket.resume();
}

export async function listenShared(path: string, host?: Host, changed?: () => void) {
  if (Buffer.byteLength(path) > 107) throw new Error("MCP socket path too long");
  const pending = new Map<string, Promise<boolean>>();
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy()).once("close", () => sockets.delete(socket));
    void (host ? acceptHost(socket, host, pending) : acceptGuest(socket, changed)).catch(() =>
      socket.destroy(),
    );
  });
  server.maxConnections = 64;
  await NodeFSP.rm(path, { force: true });
  server.listen(path);
  await NodeEvents.EventEmitter.once(server, "listening");
  await NodeFSP.chmod(path, 0o600);
  return () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
}

export function withSharedServers(
  routed: McpProviderSessionTools,
  credential: { readonly endpoint: string; readonly authorizationHeader: string },
): McpProviderSessionTools {
  if (!guest) return routed;
  const { identity, names } = guest;
  const extra = names
    .filter(
      (name) =>
        !routed.servers.some((s) => s.name === "host-" + name) &&
        !routed.disabledAgentMcpServers?.includes("host-" + name),
    )
    .map((name) => ({
      name: "host-" + name,
      transport: {
        type: "http" as const,
        url: credential.endpoint + "/up/~" + identity + "." + name,
        headers: [
          { name: "Authorization", value: credential.authorizationHeader, sensitive: true },
        ],
      },
    }));
  return extra.length
    ? agentTools(
        [...routed.servers, ...extra],
        routed.disabledSkills,
        routed.disabledAgentMcpServers,
      )
    : routed;
}
