// oxlint-disable effecttsgo/node-builtin-import -- Node pipe callbacks supervise a Linux process group for each stdio session.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeTimers from "node:timers";
import * as NodeProcess from "node:process";
import { mcpServerVariableRecord, type McpStdioTransport } from "@t3tools/contracts/agentTools";
import { type DesktopGrant } from "@t3tools/contracts/ipc";

const empty = (status: number) => new Response(null, { status });
const sessionHeader = "mcp-session-id";
type Id = number | string;
type Message = {
  jsonrpc: string;
  method?: string;
  id?: Id;
  params?: { requestId?: Id; _meta?: Record<string, unknown> };
};

async function readMessage(request: Request): Promise<Message | Response> {
  if (!request.body) return empty(400);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) return empty(413);
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString());
  if (
    value?.jsonrpc !== "2.0" ||
    typeof value.method !== "string" ||
    (value.id !== undefined && !["number", "string"].includes(typeof value.id))
  )
    return empty(400);
  return value;
}

function launch(
  name: string,
  sessionless: boolean,
  transport: McpStdioTransport,
  remove: () => void,
) {
  const session = sessionless ? null : NodeCrypto.randomUUID();
  // A late response after cancellation must never settle a reused HTTP request ID.
  let sequence = 0;
  const wireIds = new Map<Id, number>();
  const pending = new Map<number, { id: Id; finish: (response: Response) => void }>();
  // Inherit a small command-line environment, never the guest's environment or request headers.
  const { HOME, PATH, USER, LANG, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_RUNTIME_DIR } =
    NodeProcess.env;
  const child = NodeChildProcess.spawn(transport.command, transport.args, {
    detached: true,
    cwd: HOME,
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      HOME,
      PATH,
      USER,
      LANG,
      XDG_CONFIG_HOME,
      XDG_DATA_HOME,
      XDG_RUNTIME_DIR,
      ...mcpServerVariableRecord(transport.env),
    },
  });
  let stopped = false;
  // oxlint-disable-next-line effecttsgo/global-timers -- This Node child process lives outside Effect fibers and refreshes its own idle timer.
  const idle = NodeTimers.setTimeout(() => stop(), 15 * 60_000).unref();
  const stop = () => {
    if (stopped) return;
    stopped = true;
    NodeTimers.clearTimeout(idle);
    remove();
    child.stdin.destroy();
    child.stdout.destroy();
    if (child.pid) {
      try {
        NodeProcess.kill(-child.pid, "SIGKILL");
      } catch {
        /* already exited */
      }
    }
    for (const { finish } of pending.values()) finish(empty(502));
    pending.clear();
  };
  child.on("error", stop).once("exit", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop).once("end", stop);
  let buffer = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 16 * 1024 * 1024) return stop();
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);
        if (message.jsonrpc !== "2.0" || message.id === undefined) continue;
        if (message.method !== undefined) {
          child.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32601, message: "Unsupported client method" },
            }) + "\n",
          );
          continue;
        }
        const call = pending.get(message.id);
        if (!call) continue;
        call.finish(
          new Response(JSON.stringify({ ...message, id: call.id }), {
            headers: {
              "content-type": "application/json",
              ...(session ? { [sessionHeader]: session } : {}),
            },
          }),
        );
      } catch {
        return stop();
      }
    }
  });
  return {
    name,
    session,
    stop,
    send(message: Message, signal: AbortSignal) {
      const id = message.id;
      if (stopped || signal.aborted) return empty(404);
      if ((id !== undefined && pending.size >= 64) || child.stdin.writableNeedDrain)
        return empty(429);
      if (id !== undefined && wireIds.has(id)) return empty(409);
      idle.refresh();
      if (id === undefined) {
        if (message.method === "notifications/cancelled") {
          const requestId = message.params?.requestId;
          const target = requestId === undefined ? undefined : wireIds.get(requestId);
          if (target === undefined) return empty(202);
          pending.get(target)?.finish(empty(499));
          message = { ...message, params: { ...message.params, requestId: target } };
        }
        child.stdin.write(JSON.stringify(message) + "\n");
        return empty(202);
      }
      const wireId = ++sequence;
      wireIds.set(id, wireId);
      return new Promise<Response>((resolve) => {
        const lifetime = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
        const finish = (response: Response) => {
          lifetime.removeEventListener("abort", cancel);
          wireIds.delete(id);
          pending.delete(wireId);
          resolve(response);
        };
        const cancel = () => {
          finish(empty(signal.aborted ? 499 : 504));
          // HTTP cancellation closes one stream. Stdio multiplexes calls over one pipe.
          if (message.method !== "initialize" && child.stdin.writable) {
            child.stdin.write(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/cancelled",
                params: { requestId: wireId },
              }) + "\n",
            );
          }
        };
        pending.set(wireId, { id, finish });
        lifetime.addEventListener("abort", cancel, { once: true });
        child.stdin.write(JSON.stringify({ ...message, id: wireId }) + "\n");
      });
    },
  };
}

/** One bridge per approved pipe. A guest can select an approved name, never an executable. */
export function sharedStdio(
  grants: readonly DesktopGrant[],
  lookup: (name: string) => Promise<McpStdioTransport | undefined>,
) {
  const sessions = new Map<string, ReturnType<typeof launch>>();
  // A release can arrive while an initialize request is reading its body or settings.
  const starting = new Set<{ provider: string; released: boolean }>();
  const revisions = new Map<string, number>();
  let closed = false;
  return {
    releaseProvider(provider: string) {
      for (const pending of starting) if (pending.provider === provider) pending.released = true;
      for (const [key, child] of sessions) if (key === child.name + "\0" + provider) child.stop();
    },
    invalidate(pins: ReadonlyMap<string, string>) {
      for (const { name, pin } of grants) {
        if (pins.get(name) === pin) continue;
        revisions.set(name, (revisions.get(name) ?? 0) + 1);
        for (const child of sessions.values()) if (child.name === name) child.stop();
      }
    },
    async handle(name: string, request: Request): Promise<Response> {
      const provider = request.headers.get("authorization");
      if (!provider || request.headers.has("origin")) return empty(403);
      if (!["POST", "DELETE"].includes(request.method)) return empty(405);
      const key = name + "\0" + provider;
      const id = request.headers.get(sessionHeader);
      const pending = { provider, released: false };
      starting.add(pending);
      try {
        const message =
          request.method === "POST"
            ? await readMessage(request).catch(() => empty(400))
            : undefined;
        if (message instanceof Response) return message;
        // Recheck the command pin and current settings after receiving the complete request.
        const revision = revisions.get(name);
        const transport = await lookup(name).catch(() => undefined);
        if (
          closed ||
          pending.released ||
          request.signal.aborted ||
          revision !== revisions.get(name)
        )
          return empty(403);
        let current = sessions.get(key);
        if (!transport) {
          current?.stop();
          return empty(404);
        }
        // Stateless requests carry their protocol on each message. Discovery is optional.
        const initialize = message?.method === "initialize";
        const stateless =
          message?.method === "server/discover" ||
          message?.params?._meta?.["io.modelcontextprotocol/protocolVersion"] === "2026-07-28";
        if ((initialize || (stateless && !current)) && message?.id !== undefined && id === null) {
          if (!current && sessions.size >= 32) return empty(429);
          current?.stop();
          try {
            current = launch(name, !initialize, transport, () => sessions.delete(key));
          } catch {
            return empty(502);
          }
          sessions.set(key, current);
        } else if (!current || current.session !== id) return empty(404);
        if (!message) {
          current.stop();
          return empty(204);
        }
        return current.send(message, request.signal);
      } finally {
        starting.delete(pending);
      }
    },
    dispose() {
      closed = true;
      for (const entry of sessions.values()) entry.stop();
    },
  };
}
