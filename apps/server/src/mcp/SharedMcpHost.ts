import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import { environmentReferenceNames } from "./mcpEnvironmentReferences.ts";
import { sharedStdio } from "./SharedMcpStdio.ts";
import * as Shared from "./SharedMcp.ts";
import { resolveAgentTools, agentTools } from "./resolveAgentTools.ts";
import { ServerConfig } from "../config.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local pipe identity and destination pins.
import * as NodeCrypto from "node:crypto";
import * as NodeProcess from "node:process";
import { type McpStdioTransport } from "@t3tools/contracts/agentTools";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as ServerSettings from "../serverSettings.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";
import { makeHandler, sharedResolver } from "./McpGatewayHttp.ts";

export class HostOrchestration extends Context.Service<
  HostOrchestration,
  {
    readonly pin: string;
    readonly open: (
      id: string,
      access?: RuntimeMode,
    ) => {
      handler: (request: Request) => Promise<Response>;
      dispose: () => Promise<void>;
    };
  }
>()("t3/mcp/SharedMcpHost/HostOrchestration") {}

// Each desktop-approved pipe owns its own synthetic bindings. They are never
// registered as T3 credentials and cannot authenticate to any public route.
const stdioDestination = (t: McpStdioTransport) =>
  "stdio\0" + JSON.stringify([t.command, t.args, t.env.map((v) => [v.name, v.value])]);
const destinationPin = (name: string, destination: string) =>
  NodeCrypto.createHash("sha256")
    .update(name + "\0" + destination)
    .digest("hex");
const guestEnabled = NodeProcess.env.T3CODE_MCP_GUEST === "1";
// Node HTTP/2 callbacks execute outside the startup fiber.
const runChannel = Effect.runPromise;
/* oxlint-disable effecttsgo/run-effect-inside-effect -- HTTP/2 callbacks are invoked by Node after layer startup, with independent lifetimes. */
export const makeSharedHost = Effect.gen(function* () {
  const orchestration = Option.getOrUndefined(yield* Effect.serviceOption(HostOrchestration));
  const handler = yield* makeHandler;
  const gateway = yield* McpGateway.McpGateway;
  const settings = yield* ServerSettings.ServerSettingsService;
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const bridges = new Set<ReturnType<typeof sharedStdio>>();
  const changes = yield* settings.subscribeChanges;
  yield* changes.pipe(
    Stream.runForEach((config) =>
      Effect.sync(() => {
        if (!bridges.size) return;
        const pins = new Map<string, string>();
        if (!managedCapabilityDenial(settings.managedPolicy, "mcpGateway")) {
          for (const { name, transport } of resolveAgentTools(config, null).servers) {
            if (transport.type === "stdio")
              pins.set(name, destinationPin(name, stdioDestination(transport)));
          }
        }
        for (const bridge of bridges) bridge.invalidate(pins);
      }),
    ),
    Effect.forkScoped,
  );
  const eligible = Effect.fnUntraced(function* (grants?: Shared.Grant[], target?: string) {
    const config = yield* settings.getSettings;
    if (managedCapabilityDenial(settings.managedPolicy, "mcpGateway")) return [];
    const result = [];
    for (const server of resolveAgentTools(config, null).servers) {
      if (
        (target !== undefined && server.name !== target) ||
        server.name === "t3-code" ||
        server.name.length > 43 ||
        (server.transport.type === "http" && server.transport.url.includes("${")) ||
        environmentReferenceNames([server]).length > 0
      )
        continue;
      const transport = server.transport;
      // Keep existing OAuth pins. Anonymous approvals can never acquire a bearer on sign-in.
      const pin = (destination: string) => destinationPin(server.name, destination);
      const requested = grants?.find((g) => g.name === server.name);
      if (grants && !requested) continue;
      let anonymous = false;
      let fingerprint: string;
      if (transport.type === "stdio") {
        fingerprint = pin(stdioDestination(transport));
      } else {
        const signed = pin(transport.url);
        // On requests the gateway rechecks the signed route on both sides of the body read.
        const signedIn =
          requested && requested.pin !== signed
            ? false
            : target !== undefined || (yield* oauth.holdsToken(server));
        if (!signedIn && !McpGateway.anonymousDestination(server)) continue;
        anonymous = !signedIn;
        fingerprint = signedIn ? signed : pin("anonymous\0" + transport.url);
      }
      if (requested && requested.pin !== fingerprint) continue;
      result.push({ server, grant: { name: server.name, pin: fingerprint }, anonymous });
    }
    return result;
  });
  return {
    // The orchestration pin includes this desktop server's persistent environment ID,
    // even when the guest is only approved for ordinary MCP servers.
    identity: orchestration
      ? NodeCrypto.createHash("sha256").update(orchestration.pin).digest("hex")
      : undefined,
    list: async (saved?: Shared.Grant[]): Promise<Shared.Grant[]> => [
      ...(orchestration ? [{ name: "t3-code", pin: orchestration.pin }] : []),
      ...(await runChannel(eligible(saved))).map(({ server, grant, anonymous }) =>
        server.transport.type === "http" && !anonymous ? { ...grant, signedIn: true } : grant,
      ),
    ],
    open: async (grants: Shared.Grant[]) => {
      const control =
        orchestration && grants.find((g) => g.name === "t3-code" && g.pin === orchestration.pin);
      // The local control socket transports raw JSON outside the desktop IPC schema.
      if (control?.access !== undefined && !RuntimeMode.literals.includes(control.access))
        throw new Error("Invalid orchestration access");
      const selected = grants.some((g) => g.name !== "t3-code")
        ? await runChannel(eligible(grants))
        : [];
      if (!grants.length || selected.length + Number(!!control) !== grants.length)
        throw new Error("Approval expired");
      const router = control
        ? orchestration?.open(NodeCrypto.randomUUID(), control.access)
        : undefined;
      // Mark each binding busy through response consumption, including SSE.
      type Binding = { scope: Promise<McpGateway.GatewayScope>; users: number };
      const sessions = new Map<string, Binding>();
      const forget = async (binding: Binding) =>
        runChannel(gateway.forgetThread((await binding.scope).thread.threadId));
      let closed = false;
      const acquire = (key: string) => {
        if (closed) return;
        const found = sessions.get(key);
        if (found) {
          found.users++;
          return found;
        }
        let cleanup: Promise<void> | undefined;
        if (sessions.size >= 256) {
          const idle = [...sessions].find(([, entry]) => entry.users === 0);
          if (!idle) return;
          sessions.delete(idle[0]);
          cleanup = forget(idle[1]);
        }
        const threadId = ThreadId.make(NodeCrypto.randomUUID());
        const providerSessionId = NodeCrypto.randomUUID();
        const scope = Promise.resolve(cleanup).then(() => ({
          thread: {
            threadId,
            providerSessionId,
            providerInstanceId: ProviderInstanceId.make("shared"),
          },
        }));
        const binding = { scope, users: 1 };
        sessions.set(key, binding);
        return binding;
      };
      const resolve = (provider: string, name: string) => {
        // Each refresh routes one server. Keep sibling server sessions independent.
        const key = name + "\0" + provider;
        return Effect.acquireRelease(
          Effect.sync(() => {
            const binding = acquire(key);
            if (binding) {
              // Serialize refreshes with disposal. route preserves sessions for unchanged transports.
              binding.scope = binding.scope.then(async (scope) => {
                // A temporary settings failure must deny this request without poisoning later refreshes.
                const current = await runChannel(eligible(grants, name)).catch(() => []);
                await runChannel(
                  gateway.route({
                    enabled: true,
                    anonymous: current[0]?.anonymous === true,
                    threadId: scope.thread.threadId,
                    providerInstanceId: ProviderInstanceId.make("shared"),
                    credentialId: scope.thread.providerSessionId,
                    endpoint: "http://localhost/mcp",
                    authorizationHeader: "",
                    tools: agentTools(
                      current.map((s) => s.server),
                      [],
                    ),
                  }),
                );
                return scope;
              });
            }
            return binding;
          }),
          (binding) =>
            Effect.sync(() => {
              if (binding && --binding.users === 0 && !closed) {
                sessions.delete(key);
                sessions.set(key, binding);
              }
            }),
        ).pipe(
          Effect.flatMap((binding) =>
            binding ? Effect.promise(() => binding.scope) : Effect.undefined,
          ),
        );
      };
      const stdio = sharedStdio(grants, async (name) => {
        const current = await runChannel(eligible(grants, name));
        const transport = current[0]?.server.transport;
        return transport?.type === "stdio" ? transport : undefined;
      });
      if (selected.some((s) => s.server.transport.type === "stdio")) bridges.add(stdio);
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
        releaseProvider: stdio.releaseProvider,
        names: grants.map((g) => g.name),
        handle: (request: Request) => {
          if (closed) return Promise.resolve(new Response(null, { status: 403 }));
          if (new URL(request.url).pathname === "/mcp/up/t3-code") {
            if (!router) return Promise.resolve(new Response(null, { status: 403 }));
            return router.handler(new Request("http://localhost/mcp", request));
          }
          const name = new URL(request.url).pathname.slice(
            McpGateway.MCP_GATEWAY_PATH_PREFIX.length,
          );
          if (selected.some((s) => s.server.name === name && s.server.transport.type === "stdio"))
            return stdio.handle(name, request);
          return web.handler(request);
        },
        dispose: async () => {
          closed = true;
          bridges.delete(stdio);
          stdio.dispose();
          await Promise.allSettled([...sessions.values()].map(forget));
          await Promise.all([web.dispose(), router?.dispose()]);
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
