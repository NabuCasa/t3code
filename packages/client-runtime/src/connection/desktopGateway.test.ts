import { prepareBearerConnectionUpdate } from "./onboarding.ts";
import { BearerConnectionTarget } from "./model.ts";
import { BearerConnectionProfile, BearerConnectionCredential } from "./catalog.ts";
import * as Option from "effect/Option";
import { webhookAddress } from "../webhookAddress.ts";
import { recordGatewayOrigin, gatewayProofUrl } from "../environment/endpoint.ts";
import { resolveAssetUrl } from "../state/assetUrlMinter.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { bootstrapRemoteBearerSession } from "../authorization/remote.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import {
  resolveBearerEndpoint,
  makeGatewayImports,
  gatewayAddress,
  gatewayTransport,
  gatewayTarget,
  listGateway,
  pairGateway,
} from "./desktopGateway.ts";

describe("desktop gateway pairing", () => {
  it.effect("overlapping manual and background imports only redeem one host session", () =>
    Effect.gen(function* () {
      const importHost = yield* makeGatewayImports;
      const id = EnvironmentId.make("shared");
      let saved = false;
      let sessions = 0;
      const scan = importHost(
        id,
        Effect.sync(() => saved),
        Effect.gen(function* () {
          sessions++;
          yield* Effect.yieldNow;
          saved = true;
          return id;
        }),
      );
      const results = yield* Effect.all([scan, scan], { concurrency: 2 });
      expect(sessions).toBe(1);
      expect(results.filter((value) => value === id)).toHaveLength(1);
    }),
  );

  const base = "https://bluefin.example.ts.net:47338/";
  it.effect("requires native pin verification for LAN discovery and reconnects", () =>
    Effect.gen(function* () {
      const pin = "b".repeat(64);
      const lan = "https://192.168.2.12:47338";
      const open = async (host: string, fingerprint: string) => {
        expect(host).toBe("192.168.2.12");
        expect(fingerprint).toBe(pin);
        return 43123;
      };
      expect(gatewayAddress("https://bluefin.local:47338")).toBe(true);
      expect(gatewayAddress("https://example.com:47338")).toBe(false);
      const missingPin = yield* Effect.flip(gatewayTransport(lan, undefined, open));
      expect(missingPin.i18nMessage).toBeDefined();
      expect(missingPin.detail).toBe(
        "Could not pair with the desktop gateway. Check the network, certificate and pairing link.",
      );
      expect(yield* Effect.isFailure(gatewayTransport(lan, pin, undefined))).toBe(true);
      expect(yield* Effect.isFailure(gatewayTransport(base, pin, open))).toBe(true);
      expect(yield* Effect.isFailure(gatewayTransport(lan, pin, open))).toBe(true);
      const transport = yield* gatewayTransport(lan, pin, open, "c".repeat(32));
      const target = gatewayTarget(transport, EnvironmentId.make("two"), "");
      expect(target.wsBaseUrl).toBe("ws://127.0.0.1:43123/desktop/two/ws");
      recordGatewayOrigin(target.httpBaseUrl, "https://host.test");
      expect(gatewayProofUrl(target.httpBaseUrl + "oauth/token")).toBe(
        "https://host.test/oauth/token",
      );
    }),
  );
  it.effect(
    "resolves saved pinned routes to the authenticated descriptor and socket endpoints",
    () =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("two");
        const base = "https://192.168.1.2:47338";
        const gatewayPin = "b".repeat(64);
        const profile = new BearerConnectionProfile({
          environmentId,
          connectionId: "two",
          label: "Two",
          gatewayPin,
          httpBaseUrl: base + "/desktop/two/",
          wsBaseUrl: "wss://192.168.1.2:47338/desktop/two/ws",
        });
        expect(yield* Effect.isFailure(resolveBearerEndpoint(profile, {}))).toBe(true);
        const endpoint = yield* resolveBearerEndpoint(profile, {
          gatewayDeviceKey: (origin, pin) =>
            Effect.succeed(origin === base && pin === gatewayPin ? "a".repeat(32) : undefined),
          openGateway: async (host, pin, key) => {
            expect([host, pin, key]).toEqual(["192.168.1.2", gatewayPin, "a".repeat(32)]);
            return 43124;
          },
        });
        expect(endpoint.httpBaseUrl).toBe("http://127.0.0.1:43124/desktop/two/");
        expect(endpoint.wsBaseUrl).toBe("ws://127.0.0.1:43124/desktop/two/ws");
      }),
  );
  it.effect("preserves both gateway endpoints when saving the displayed address", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("two");
      const common = { environmentId, connectionId: "two", label: "Two" };
      const { httpBaseUrl, wsBaseUrl } = gatewayTarget(base, environmentId, "test");
      const profile = new BearerConnectionProfile({ ...common, httpBaseUrl, wsBaseUrl });
      const entry = Option.some({
        target: new BearerConnectionTarget(common),
        profile: Option.some(profile),
        enabled: true,
      });
      const credential = Option.some(new BearerConnectionCredential({ token: "test" }));
      const saved = yield* prepareBearerConnectionUpdate({
        input: { environmentId, httpBaseUrl },
        entry,
        credential,
      });
      expect(saved.profile).toEqual(profile);
      expect(
        yield* Effect.isFailure(
          prepareBearerConnectionUpdate({
            input: { environmentId, httpBaseUrl: base },
            entry,
            credential,
          }),
        ),
      ).toBe(true);
    }),
  );
  it("keeps signed API links on their route without rewriting absolute links", () => {
    const route = base + "desktop/one/";
    expect(resolveAssetUrl(route, "/api/assets/token/icon?signature=a%2Bb")).toBe(
      route + "api/assets/token/icon?signature=a%2Bb",
    );
    expect(resolveAssetUrl(route, "/api/uploads/attachment?token=abc")).toBe(
      route + "api/uploads/attachment?token=abc",
    );
    expect(resolveAssetUrl(route, "https://cdn.example/icon")).toBe("https://cdn.example/icon");
  });
  it("binds renewal and socket proofs to the current upstream without changing the actual transport", () => {
    const route = base + "desktop/two/";
    recordGatewayOrigin(route, "http://127.0.0.1:1234");
    expect(gatewayProofUrl(route + "oauth/token")).toBe("http://127.0.0.1:1234/oauth/token");
    recordGatewayOrigin(route, "https://host.test");
    expect(gatewayProofUrl(route + "ws?ticket=abc")).toBe("https://host.test/ws");
    recordGatewayOrigin(route, undefined);
    expect(gatewayProofUrl(route + "ws")).toBe(route + "ws");
  });
  it("routes fallback webhooks through the gateway and leaves public URLs alone", () => {
    const route = base + "desktop/two/";
    const endpoint = { path: "/api/hook", url: null, hasSecret: true };
    expect(webhookAddress(endpoint, route).address).toBe(route + "api/hook");
    expect(webhookAddress({ ...endpoint, url: "https://public.test/hook" }, route).address).toBe(
      "https://public.test/hook",
    );
  });
  it("limits discovery to the dedicated private endpoint", () => {
    expect(gatewayAddress(base)).toBe(true);
    expect(gatewayAddress("http://100.64.1.2:47338")).toBe(false);
    expect(gatewayAddress("http://example.com:47338")).toBe(false);
    expect(gatewayAddress("http://100.64.1.2:5000")).toBe(false);
  });
  it.effect("uses one origin for discovery, pairing, token exchange and sockets", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const responses: unknown[] = [
        ["two"],
        "code",
        {
          access_token: "access",
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "orchestration:read",
        },
      ];
      const layer = layerRemoteHttpClient(async (input) => {
        calls.push(String(input));
        return Response.json(responses.shift());
      });
      const code = "gateway-" + "a".repeat(64);
      const id = EnvironmentId.make("two");
      yield* Effect.gen(function* () {
        expect(yield* listGateway(base, code)).toEqual([id]);
        const target = gatewayTarget(base, id, yield* pairGateway(base, code, id));
        expect(target.wsBaseUrl).toBe("wss://bluefin.example.ts.net:47338/desktop/two/ws");
        yield* bootstrapRemoteBearerSession(target);
      }).pipe(Effect.provide(layer));
      expect(calls).toEqual(
        ["desktop", "desktop/two/pair", "desktop/two/oauth/token"].map((path) => base + path),
      );
    }),
  );
});
