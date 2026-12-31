import type * as Scope from "effect/Scope";
import * as Context from "effect/Context";
import * as Shared from "./SharedMcp.ts";
// HTTP routes relay bytes verbatim, except Antigravity's quoted argument keys, and add the upstream
// token on the last hop.
// Claude command routes use the same session check before bridging JSON-RPC to stdio.
import { mcpServerVariableRecord } from "@t3tools/contracts/agentTools";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import { requestUrl } from "../requestUrl.ts";
import * as ServerSettings from "../serverSettings.ts";
import { mayHoldQuotedKeys, unwrapQuotedArgumentKeys } from "./antigravityToolCall.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import * as McpGateway from "./McpGateway.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import { gatewayStillAllows } from "./mcpGatewayPolicy.ts";
import * as McpSignInNotices from "./McpSignInNotices.ts";

/** JSON-RPC requests are small; a body past this is not one an MCP client sends. */
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const SESSION_HEADER = "mcp-session-id";

const isForwardedRequestHeader = (name: string) =>
  name === "accept" ||
  name === "content-type" ||
  name === "last-event-id" ||
  // mcp-protocol-version and the per-message headers of newer protocols; the session id is
  // checked against the route first.
  (name.startsWith("mcp-") && name !== SESSION_HEADER);

const isForwardedResponseHeader = (name: string) =>
  name === "content-type" || name.startsWith("mcp-");

const refuse = (status: number, error: string, message: string) =>
  HttpServerResponse.jsonUnsafe(
    { error, message },
    { status, headers: { "cache-control": "no-store" } },
  );

class RequestTooLarge {
  readonly _tag = "RequestTooLarge";
}

/** Reads at most `MAX_REQUEST_BYTES`, whatever Content-Length claims. */
const readBounded = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    return request.stream.pipe(
      Stream.runForEach((chunk) =>
        Effect.suspend(() => {
          size += chunk.byteLength;
          if (size > MAX_REQUEST_BYTES) return Effect.fail(new RequestTooLarge());
          chunks.push(chunk);
          return Effect.void;
        }),
      ),
      Effect.map(() => {
        const body = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return body;
      }),
    );
  });

const decodeMethod = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ method: Schema.String })),
);
/** The messages a client opens a session with, before it calls anything. */
const isHandshake = (body: Uint8Array) => {
  const message = decodeMethod(new TextDecoder().decode(body));
  return Option.isSome(message) && ["initialize", "server/discover"].includes(message.value.method);
};

// Only the private, in-process router can supply this binding.
export const sharedResolver = Context.Reference<
  | ((
      key: string,
      name: string,
    ) => Effect.Effect<McpGateway.GatewayScope | undefined, never, Scope.Scope>)
  | undefined
>("t3/mcp/sharedResolver", { defaultValue: () => undefined });

export const makeHandler = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const gateway = yield* McpGateway.McpGateway;
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const client = yield* HttpClient.HttpClient;

  /**
   * Whether current settings still give the thread this server at the routed address. Routes are
   * recorded when a session is prepared; settings or the thread's switches may have changed since.
   */
  const stillAllowed = Effect.fn("McpGatewayHttp.stillAllowed")(
    function* (
      threadId: ThreadId,
      upstream: Parameters<typeof gatewayStillAllows>[2],
      shared = false,
    ) {
      const current = yield* settings.getSettings;
      if (shared) return gatewayStillAllows(current, { projectId: null }, upstream);
      const thread = yield* projections.findThread(threadId);
      return gatewayStillAllows(current, thread?.deletedAt === null ? thread : null, upstream);
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => false)),
  );

  const notices = yield* McpSignInNotices.McpSignInNotices;

  return Effect.gen(function* () {
    const shared = yield* sharedResolver;
    const request = yield* HttpServerRequest.HttpServerRequest;
    // The transport allows no browser Origin; refuse it before credentials, as the MCP spec requires.
    if (request.headers.origin !== undefined) return HttpServerResponse.empty({ status: 403 });
    const url = requestUrl(request);
    if (Option.isNone(url)) return HttpServerResponse.empty({ status: 400 });
    const name = url.value.pathname.slice(McpGateway.MCP_GATEWAY_PATH_PREFIX.length);
    if (name.length === 0 || name.includes("/")) return HttpServerResponse.empty({ status: 404 });
    const method = request.method;
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, POST, DELETE" } });
    }

    // Only a provider session's own credential: outside MCP clients and linked environments
    // authenticate to /mcp, never to a user's upstreams.
    const bearer = parseBearerToken(request) ?? "";
    const resolve = () => (shared ? shared(bearer, name) : registry.resolve(bearer));
    const scope = yield* resolve();
    if (scope === undefined) {
      yield* Effect.logWarning("mcp-gateway.refused", { server: name, reason: "credential" });
      return HttpServerResponse.jsonUnsafe(
        {
          error: "invalid_mcp_credential",
          message: "A valid T3 Code MCP credential is required.",
        },
        {
          status: 401,
          headers: {
            "cache-control": "no-store",
            "www-authenticate": 'Bearer error="invalid_token"',
          },
        },
      );
    }
    if (!shared && /^~[a-f0-9]{64}\./u.test(name)) {
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(request.headers)) {
        if (value !== undefined && (isForwardedRequestHeader(key) || key === SESSION_HEADER))
          headers[key] = value;
      }
      const payload =
        method === "POST"
          ? yield* readBounded(request).pipe(
              Effect.catchTags({ RequestTooLarge: () => Effect.undefined }),
            )
          : undefined;
      if (method === "POST" && !payload) return HttpServerResponse.empty({ status: 413 });
      const current = yield* registry.resolve(bearer);
      if (
        !current ||
        current.revoked?.aborted ||
        current.thread.providerSessionId !== scope.thread.providerSessionId ||
        current.thread.threadId !== scope.thread.threadId
      )
        return HttpServerResponse.empty({ status: 401 });
      const attached = yield* gateway.sharedLifetime(scope);
      if (!attached) return HttpServerResponse.empty({ status: 401 });
      return yield* Shared.forwardShared(
        name.slice(1),
        scope.thread.providerSessionId,
        method,
        headers,
        payload,
        current.revoked ? AbortSignal.any([current.revoked, attached]) : attached,
      );
    }
    const { threadId, providerSessionId } = scope.thread;
    const route = name.startsWith("~")
      ? (yield* gateway.stdio(threadId, providerSessionId))?.get(name)
      : yield* gateway.upstream(scope, name);
    const allowed =
      route &&
      (yield* stillAllowed(threadId, "upstream" in route ? route.upstream : route, !!shared));
    if (route === undefined || !allowed) {
      yield* Effect.logWarning("mcp-gateway.refused", {
        threadId: scope.thread.threadId,
        server: name,
        reason: route === undefined ? "not_routed" : "not_allowed",
      });
      return HttpServerResponse.empty({ status: 404 });
    }

    // An upstream session belongs to the credential it was created for; an unknown one is
    // answered as expired, so the agent starts its own.
    const sessionId = request.headers[SESSION_HEADER];
    if (sessionId !== undefined && "ownsSession" in route && !route.ownsSession(sessionId)) {
      return HttpServerResponse.empty({ status: 404 });
    }

    let body: Uint8Array | undefined;
    if (method === "POST") {
      const declared = Number(request.headers["content-length"] ?? "0");
      if (declared > MAX_REQUEST_BYTES) return HttpServerResponse.empty({ status: 413 });
      const read = yield* readBounded(request).pipe(
        Effect.asSome,
        Effect.catchTags({ RequestTooLarge: () => Effect.succeedNone }),
      );
      if (Option.isNone(read)) return HttpServerResponse.empty({ status: 413 });
      body = read.value;
      if (mayHoldQuotedKeys(body)) {
        const instances = deriveProviderInstanceConfigMap(yield* settings.getSettings);
        if (instances[scope.thread.providerInstanceId]?.driver === "antigravity") {
          body = unwrapQuotedArgumentKeys(body);
        }
      }
    }

    if ("handle" in route) {
      const current = yield* registry.resolve(bearer);
      if (
        current?.thread.threadId !== threadId ||
        current.thread.providerSessionId !== providerSessionId ||
        (yield* gateway.stdio(threadId, providerSessionId))?.get(name) !== route ||
        !(yield* stillAllowed(threadId, route))
      )
        return HttpServerResponse.empty({ status: 404 });
      return yield* route.handle(method, sessionId, body);
    }
    const { upstream } = route;
    const forwarded: Record<string, string> = {};
    for (const [header, value] of Object.entries(request.headers)) {
      if (value !== undefined && isForwardedRequestHeader(header)) forwarded[header] = value;
    }
    if (sessionId !== undefined) forwarded[SESSION_HEADER] = sessionId;
    // Header names are case-insensitive; the configured Authorization must not outlive the token.
    const configured = Object.fromEntries(
      Object.entries(mcpServerVariableRecord(upstream.transport.headers)).filter(
        ([header]) => header.toLowerCase() !== "authorization",
      ),
    );
    // Scoped to this request, so an agent that hangs up cancels the upstream call too.
    const http = HttpClient.withScope(client);
    const send = (token: string | undefined) => {
      let outgoing = HttpClientRequest.make(method)(upstream.transport.url).pipe(
        HttpClientRequest.setHeaders({ ...configured, ...forwarded }),
      );
      if (token !== undefined) outgoing = HttpClientRequest.bearerToken(outgoing, token);
      if (body !== undefined) {
        outgoing = HttpClientRequest.bodyUint8Array(
          outgoing,
          body,
          request.headers["content-type"] ?? "application/json",
        );
      }
      return http.execute(outgoing).pipe(
        // A redirect would carry the token to an address nobody configured.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        // Span attributes would record the upstream URL.
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );
    };

    /**
     * Authorization as of now, checked right before anything goes upstream: the credential still
     * resolves to this session, the route is still current, and settings still allow it.
     */
    const authorized = Effect.gen(function* () {
      const current = yield* resolve();
      return (
        current?.thread.providerSessionId === scope.thread.providerSessionId &&
        current.thread.threadId === scope.thread.threadId &&
        (yield* route.active) &&
        (yield* stillAllowed(scope.thread.threadId, upstream, !!shared))
      );
    });
    const revokedResponse = HttpServerResponse.empty({ status: 404 });
    /** Runs `work` unless the route ends first; undefined when it did. */
    const whileRouted = <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.raceFirst(
        route.active.pipe(
          Effect.flatMap((active) =>
            active ? work.pipe(Effect.map((value) => ({ value }))) : Effect.undefined,
          ),
        ),
        route.ended.pipe(Effect.as(undefined)),
      );

    const signInRequired = whileRouted(
      Effect.gen(function* () {
        route.setSignInRequired(true);
        // Startup failures live in Settings. Only a failed call mid-turn needs a chat prompt.
        if (!shared && body !== undefined && !isHandshake(body)) {
          yield* notices.announce(scope.thread.threadId, name);
        }
        return refuse(
          401,
          "mcp_sign_in_required",
          `Sign in to ${name} in T3 Code, then try again.`,
        );
      }),
    ).pipe(Effect.map((result) => result?.value ?? revokedResponse));

    const token = upstream.anonymous
      ? { value: undefined }
      : yield* whileRouted(oauth.accessToken(upstream));
    if (token === undefined) return revokedResponse;
    if (token.value === undefined && !upstream.anonymous) return yield* signInRequired;
    if (!(yield* authorized)) return revokedResponse;
    const sent = yield* whileRouted(send(token.value));
    if (sent === undefined) return revokedResponse;
    let response = sent.value;
    if (response.status === 401 && upstream.anonymous) {
      // The guest cannot fix the host approval by refreshing its own credentials.
      return refuse(
        403,
        "mcp_host_approval_required",
        `${name} rejected anonymous access. On the desktop, sign in under Settings → Tools if needed. Then open Settings → Environments, select this guest, refresh Host access and select host-${name} (Signed in). Start a new guest session.`,
      );
    }
    if (response.status === 401) {
      // The upstream may have revoked it early: refresh once, then ask for a new sign-in.
      const next = yield* whileRouted(oauth.accessToken(upstream, token.value));
      if (next === undefined) return revokedResponse;
      if (next.value === undefined || next.value === token.value) return yield* signInRequired;
      // Anything may have changed while the refresh waited.
      if (!(yield* authorized)) return revokedResponse;
      const retried = yield* whileRouted(send(next.value));
      if (retried === undefined) return revokedResponse;
      response = retried.value;
      if (response.status === 401) return yield* signInRequired;
    }
    if (response.status >= 300 && response.status < 400) {
      yield* Effect.logWarning("mcp-gateway.refused", {
        threadId: scope.thread.threadId,
        server: name,
        reason: "upstream_redirect",
      });
      return refuse(502, "mcp_upstream_redirect", `${name} answered with a redirect.`);
    }
    if (!(yield* route.active)) return revokedResponse;
    const issued = response.headers[SESSION_HEADER];
    if (issued !== undefined && response.status < 300) route.claimSession(issued);
    if (response.status < 300) route.setSignInRequired(false);
    if (method === "DELETE" && sessionId !== undefined && response.status < 300) {
      route.dropSession(sessionId);
    }
    const headers: Record<string, string> = {
      // Event streams must reach the agent as they arrive, not after compression buffers them.
      "cache-control": "no-store, no-transform",
    };
    for (const [header, value] of Object.entries(response.headers)) {
      if (value !== undefined && isForwardedResponseHeader(header)) headers[header] = value;
    }
    if (response.status === 204 || response.status === 205)
      return HttpServerResponse.empty({ status: response.status, headers });
    return HttpServerResponse.stream(
      // Revoking the credential or changing settings ends a stream already open.
      response.stream.pipe(Stream.interruptWhen(route.ended)),
      {
        status: response.status,
        headers,
        ...(headers["content-type"] ? { contentType: headers["content-type"] } : {}),
      },
    );
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("mcp-gateway.upstream-failed", {
        cause:
          typeof cause === "object" && cause !== null && "_tag" in cause ? cause._tag : "unknown",
      }).pipe(
        Effect.as(refuse(502, "mcp_upstream_unreachable", "The MCP server couldn't be reached.")),
      ),
    ),
  );
});

/** Settings changes end open relays; their next request is checked against the new settings. */
const layerPolicyWatch = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const gateway = yield* McpGateway.McpGateway;
    yield* settings.streamChanges.pipe(Stream.runForEach(gateway.policyChanged), Effect.forkScoped);
  }),
);

export const layer = Layer.mergeAll(
  Layer.unwrap(
    makeHandler.pipe(
      Effect.map((handler) =>
        HttpRouter.add("*", `${McpGateway.MCP_GATEWAY_PATH_PREFIX}*`, handler),
      ),
    ),
  ),
  layerPolicyWatch,
).pipe(
  // Its own fetch client: redirect handling above depends on it.
  Layer.provide(FetchHttpClient.layer),
);
