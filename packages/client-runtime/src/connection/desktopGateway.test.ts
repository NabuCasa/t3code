import { resolveAssetUrl } from "../state/assetUrlMinter.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { bootstrapRemoteBearerSession } from "../authorization/remote.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import { gatewayAddress, gatewayTarget, listGateway, pairGateway } from "./desktopGateway.ts";

describe("desktop gateway pairing", () => {
  const base = "http://100.64.1.2:47338/";
  it("keeps signed API links on their route without rewriting absolute links", () => {
    const route = base + "desktop/one/";
    expect(resolveAssetUrl(route, "/api/assets/token/icon?signature=a%2Bb")).toBe(
      route + "api/assets/token/icon?signature=a%2Bb",
    );
    expect(resolveAssetUrl(route, "https://cdn.example/icon")).toBe("https://cdn.example/icon");
  });
  it("limits discovery to the dedicated private endpoint", () => {
    expect(gatewayAddress(base)).toBe(true);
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
        expect(target.wsBaseUrl).toBe("ws://100.64.1.2:47338/desktop/two/ws");
        yield* bootstrapRemoteBearerSession(target);
      }).pipe(Effect.provide(layer));
      expect(calls).toEqual(
        ["desktop", "desktop/two/pair", "desktop/two/oauth/token"].map((path) => base + path),
      );
    }),
  );
});
