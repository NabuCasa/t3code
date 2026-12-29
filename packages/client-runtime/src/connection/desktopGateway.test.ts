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
  makeGatewayImports,
  gatewayAddress,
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
