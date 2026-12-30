import type { BearerConnectionProfile } from "./catalog.ts";
import { isGatewayLanHost } from "@t3tools/shared/hostClassification";
import { registerLocalGateway } from "../environment/endpoint.ts";
import type { ConnectionCredentialStore } from "./credentialStore.ts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import { ConnectionBlockedError } from "./model.ts";

export const gatewayCode = /^gateway-[a-f0-9]{64}(?:-[a-f0-9]{64})?$/;

export function gatewayAddress(base: string) {
  const url = new URL(base);
  return (
    url.protocol === "https:" &&
    url.port === "47338" &&
    (isGatewayLanHost(url.hostname) || /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(url.hostname)) &&
    !url.username &&
    !url.password
  );
}

export function gatewayTarget(base: string, id: EnvironmentId, credential: string) {
  const url = new URL("/desktop/" + id + "/", base);
  const httpBaseUrl = url.toString();
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname += "ws";
  return { httpBaseUrl, wsBaseUrl: url.toString(), credential };
}

export const gatewayError = () =>
  new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(
      msg(
        "Could not pair with the desktop gateway. Check the network, certificate and pairing link.",
      ),
    ),
  });

type OpenGateway = ConnectionCredentialStore["Service"]["openGateway"];
export const gatewayTransport = Effect.fn("desktopGateway.transport")(function* (
  base: string,
  pin: string | undefined,
  open: OpenGateway,
  deviceKey?: string,
) {
  if (!gatewayAddress(base)) return yield* gatewayError();
  const url = new URL(base);
  if (!isGatewayLanHost(url.hostname)) {
    if (pin !== undefined) return yield* gatewayError();
    return url.origin;
  }
  if (
    !pin ||
    !/^[a-f0-9]{64}$/.test(pin) ||
    !open ||
    !deviceKey ||
    !/^[a-f0-9]{32}$/.test(deviceKey)
  )
    return yield* gatewayError();
  const port = yield* Effect.tryPromise({
    try: () => open(url.hostname, pin, deviceKey),
    catch: gatewayError,
  });
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return yield* gatewayError();
  return registerLocalGateway(port);
});
// Descriptor probes and authorization must use the same bridge and descriptor cache key.
export const resolveBearerEndpoint = Effect.fn("desktopGateway.resolveBearerEndpoint")(function* (
  profile: BearerConnectionProfile,
  credentials: Pick<ConnectionCredentialStore["Service"], "openGateway" | "gatewayDeviceKey">,
) {
  if (!profile.gatewayPin) return profile;
  const url = URL.parse(profile.httpBaseUrl);
  if (!url || !credentials.gatewayDeviceKey) return yield* gatewayError();
  const key = yield* credentials.gatewayDeviceKey(url.origin, profile.gatewayPin);
  const transport = yield* gatewayTransport(
    profile.httpBaseUrl,
    profile.gatewayPin,
    credentials.openGateway,
    key,
  );
  return gatewayTarget(transport, profile.environmentId, "");
});

const post = Effect.fn("desktopGateway.post")(
  function* (base: string, code: string, path: string, open?: OpenGateway) {
    if (!gatewayAddress(base) || !gatewayCode.test(code)) return yield* gatewayError();
    const transport = yield* gatewayTransport(base, code.split("-")[2], open, code.slice(8, 40));
    const client = yield* HttpClient.HttpClient;
    const reply = yield* client.post(new URL("/desktop" + path, transport), {
      headers: { authorization: "Bearer " + code.slice(0, 72) },
    });
    if (reply.status !== 200) return yield* gatewayError();
    return yield* reply.json;
  },
  Effect.timeout("45 seconds"),
  Effect.mapError(gatewayError),
);

export const listGateway = (base: string, code: string, open?: OpenGateway) =>
  post(base, code, "", open).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(EnvironmentId))),
    Effect.filterOrFail(
      (ids) => ids.length <= 512 && ids.every((id) => /^[\w-]{1,128}$/.test(id)),
      gatewayError,
    ),
    Effect.mapError(gatewayError),
  );
export const pairGateway = (base: string, code: string, id: EnvironmentId, open?: OpenGateway) =>
  post(base, code, "/" + id + "/pair", open).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.String)),
    Effect.mapError(gatewayError),
  );

// One lock table per onboarding service, shared by manual pairing and background scans.
// Registration alone is too late to serialize: redeeming a code creates a host session.
export const makeGatewayImports = Effect.gen(function* () {
  const locks = yield* KeyedLock.make<EnvironmentId>();
  return <E, R>(
    id: EnvironmentId,
    saved: Effect.Effect<boolean>,
    pairAndSave: Effect.Effect<EnvironmentId | undefined, E, R>,
  ) =>
    locks.withLock(
      id,
      Effect.flatMap(saved, (present) => (present ? Effect.undefined : pairAndSave)),
    );
});
