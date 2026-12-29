import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import { ConnectionBlockedError } from "./model.ts";

export const gatewayCode = /^gateway-[a-f0-9]{64}$/;

export function gatewayAddress(base: string) {
  const url = new URL(base);
  return (
    url.protocol === "https:" &&
    url.port === "47338" &&
    /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(url.hostname) &&
    !url.username &&
    !url.password
  );
}

export function gatewayTarget(base: string, id: EnvironmentId, credential: string) {
  const url = new URL("/desktop/" + id + "/", base);
  const httpBaseUrl = url.toString();
  url.protocol = "wss:";
  url.pathname += "ws";
  return { httpBaseUrl, wsBaseUrl: url.toString(), credential };
}

export const gatewayError = () =>
  new ConnectionBlockedError({
    reason: "configuration",
    detail:
      "Could not pair with the desktop gateway. Check Tailscale, the pairing code and active SSH connections.",
  });

const post = Effect.fn("desktopGateway.post")(
  function* (base: string, code: string, path: string) {
    if (!gatewayAddress(base) || !gatewayCode.test(code)) return yield* gatewayError();
    const client = yield* HttpClient.HttpClient;
    const reply = yield* client.post(new URL("/desktop" + path, base), {
      headers: { authorization: "Bearer " + code },
    });
    if (reply.status !== 200) return yield* gatewayError();
    return yield* reply.json;
  },
  Effect.timeout("45 seconds"),
  Effect.mapError(gatewayError),
);

export const listGateway = (base: string, code: string) =>
  post(base, code, "").pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(EnvironmentId))),
    Effect.filterOrFail(
      (ids) => ids.length <= 512 && ids.every((id) => /^[\w-]{1,128}$/.test(id)),
      gatewayError,
    ),
    Effect.mapError(gatewayError),
  );
export const pairGateway = (base: string, code: string, id: EnvironmentId) =>
  post(base, code, "/" + id + "/pair").pipe(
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
