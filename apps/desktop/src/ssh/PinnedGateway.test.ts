// oxlint-disable-next-line effecttsgo/node-builtin-import -- Remove the temporary TLS configuration after testing the native bridge.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Match the platform temporary directory.
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { makeSocketOwnerCheck } from "../connectionOwner.ts";
import * as NodeTls from "node:tls";
import { expect, vi } from "vite-plus/test";
import { makeGatewayManager } from "./GatewayManager.ts";
import { makeGatewayBridges } from "./PinnedGateway.ts";

it.effect(
  "withholds device credentials until pin verification and client traffic until device approval",
  () =>
    Effect.gen(function* () {
      const check = yield* makeSocketOwnerCheck;
      yield* Effect.promise(async () => {
        const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-pin-"));
        const host = "192.168.1.5";
        let port = 0;
        const requests: string[] = [];
        const manager = await makeGatewayManager(NodePath.join(dir, "config.json"), () => [], {
          addresses: () => [host],
          listen: (server, _host, report) => {
            server.prependListener("request", (req) => requests.push(req.url ?? ""));
            server.listen(0, "127.0.0.1", () => {
              const address = server.address();
              if (!address || typeof address === "string") throw new Error("Missing TLS listener");
              port = address.port;
              report(null);
            });
            return () => {};
          },
        });
        const bridges = makeGatewayBridges(check, (options) =>
          NodeTls.connect({ ...options, host: "127.0.0.1", port }),
        );
        try {
          await manager.run({ action: "enable", host });
          await vi.waitFor(() => expect(manager.status().ready).toBe(true));
          const { link } = await manager.run({ action: "add", name: "Test", ip: "" });
          if (!link) throw new Error("Missing link");
          const [, secret, pin] = new URL(link).hash.split("-");
          if (!secret || !pin) throw new Error("Missing gateway credentials");
          const key = secret.slice(0, 32);
          const probe = async (fingerprint: string, deviceKey: string) => {
            const local = await bridges.open(host, fingerprint, deviceKey);
            // oxlint-disable-next-line effecttsgo/global-fetch -- Exercise the native fetch client over a real loopback TLS bridge.
            return fetch("http://127.0.0.1:" + local + "/desktop", {
              method: "POST",
              headers: { authorization: "Bearer gateway-" + secret },
            });
          };
          await expect(probe("0".repeat(64), key)).rejects.toThrow();
          expect(requests).toEqual([]);
          await expect(probe(pin, "0".repeat(32))).rejects.toThrow();
          expect(requests).toEqual(["/desktop/device"]);
          const response = await probe(pin, key);
          expect(response.status).toBe(200);
          expect(await response.json()).toEqual([]);
          expect(requests).toEqual(["/desktop/device", "/desktop/device", "/desktop"]);
        } finally {
          bridges.close();
          manager.close();
          await NodeFSP.rm(dir, { recursive: true, force: true });
        }
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it("refuses foreign and unverifiable loopback clients before dialing upstream", async () => {
  const dial = vi.fn(() => {
    throw new Error("unexpected upstream dial");
  });
  const check = vi.fn(async () => false).mockRejectedValueOnce(new Error("lookup failed"));
  const bridges = makeGatewayBridges(check, dial);
  try {
    const port = await bridges.open("192.168.1.5", "a".repeat(64), "b".repeat(32));
    for (let i = 0; i < 2; i++) {
      // oxlint-disable-next-line effecttsgo/global-fetch -- Exercise a real loopback socket.
      await expect(fetch("http://127.0.0.1:" + port, { method: "POST" })).rejects.toThrow();
    }
    expect(check).toHaveBeenCalledTimes(2);
    expect(dial).not.toHaveBeenCalled();
  } finally {
    bridges.close();
  }
});
