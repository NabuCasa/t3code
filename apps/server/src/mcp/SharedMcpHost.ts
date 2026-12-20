import * as Shared from "./SharedMcp.ts";
import { resolveAgentTools, agentTools } from "./resolveAgentTools.ts";
import { ServerConfig } from "../config.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local pipe identity and destination pins.
import * as NodeCrypto from "node:crypto";
import * as NodeProcess from "node:process";
import { ThreadId, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient, HttpRouter } from "effect/http";
import * as ServerSettings from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";
import { makeHandler, sharedResolver } from "./McpGatewayHttp.ts";

// Each desktop-approved pipe owns its own synthetic bindings. They are never
// registered as T3 credentials and cannot authenticate to any public route.
const guestEnabled = NodeProcess.env.T3CODE_MCP_GUEST === "1";
// Node HTTP/2 callbacks execute outside the startup fiber.
const runChannel = Effect.runPromise;
/* oxlint-disable effecttsgo/run-effect-inside-effect -- HTTP/2 callbacks are invoked by Node after layer startup, with independent lifetimes. */
export const makeSharedHost = Effect.gen(function* () {
  const handler = yield* makeHandler;
  const gateway = yield* McpGateway.McpGateway;
  const settings = yield* ServerSettings.ServerSettingsService;
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const eligible = Effect.gen(function* () {
    const config = yield* settings.getSettings;
    if (!config.mcpGatewayEnabled) return [];
    const result = [];
    for (const server of resolveAgentTools(config, null).servers) {
      if (
        server.name.length > 43 ||
        server.transport.type !== "http" ||
        server.transport.url.includes("${") ||
        !(yield* oauth.holdsToken(server))
      )
        continue;
      result.push({
        server,
        grant: {
          name: server.name,
          pin: NodeCrypto.createHash("sha256")
            .update(server.name + "\0" + server.transport.url)
            .digest("hex"),
        },
      });
    }
    return result;
  });
  return {
    list: async () => (await runChannel(eligible)).map((s) => s.grant),
    open: async (grants: Shared.Grant[]) => {
      const selected = (await runChannel(eligible)).filter(({ grant }) =>
        grants.some((g) => g.name === grant.name && g.pin === grant.pin),
      );
      if (!selected.length || selected.length !== grants.length)
        throw new Error("Approval expired");
      const sessions = new Map<string, Promise<McpGateway.GatewayScope>>();
      let closed = false;
      const resolve = (key: string) =>
        Effect.promise(async () => {
          if (closed) return undefined;
          const found = sessions.get(key);
          if (found) return found;
          if (sessions.size >= 256) return undefined;
          const threadId = ThreadId.make(NodeCrypto.randomUUID());
          const providerSessionId = NodeCrypto.randomUUID();
          const binding = runChannel(
            gateway.route({
              enabled: true,
              threadId,
              providerInstanceId: ProviderInstanceId.make("shared"),
              credentialId: providerSessionId,
              endpoint: "http://localhost/mcp",
              authorizationHeader: "",
              tools: agentTools(
                selected.map((s) => s.server),
                [],
              ),
            }),
          ).then(() => ({ thread: { threadId, providerSessionId } }));
          sessions.set(key, binding);
          return binding;
        });
      const web = HttpRouter.toWebHandler(
        HttpRouter.add(
          "*",
          `${McpGateway.MCP_GATEWAY_PATH_PREFIX}*`,
          Effect.provideService(handler, sharedResolver, resolve),
        ),
        {
          disableLogger: true,
        },
      );
      return {
        names: selected.map((s) => s.grant.name),
        handle: web.handler,
        dispose: async () => {
          closed = true;
          await Promise.allSettled(
            [...sessions.values()].map(async (pending) =>
              runChannel(gateway.forgetThread((await pending).thread.threadId)),
            ),
          );
          await web.dispose();
        },
      };
    },
  } satisfies Shared.Host;
});

/* oxlint-enable effecttsgo/run-effect-inside-effect */
export const sharedLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    if (NodeProcess.platform !== "linux") return;
    const desktop = config.mode === "desktop";
    if (!desktop && !guestEnabled) return;
    const host = desktop ? yield* makeSharedHost : undefined;
    const path = config.stateDir + (desktop ? "/host-mcp.sock" : "/guest-mcp.sock");
    yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => Shared.listenShared(path, host),
        catch: () => ({ _tag: "SocketUnavailable" as const }),
      }),
      (stop) => Effect.sync(stop),
    ).pipe(Effect.catch(() => Effect.logWarning("Local MCP sharing unavailable")));
  }),
).pipe(Layer.provide(FetchHttpClient.layer));
