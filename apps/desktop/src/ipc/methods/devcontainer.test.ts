import * as NodeNet from "node:net";
import { DesktopEnvironment } from "../../app/DesktopEnvironment.ts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";
import { DesktopConnectionCatalogStore } from "../../app/DesktopConnectionCatalogStore.ts";
import * as Docker from "../../devcontainer/docker.ts";
import { attachDevcontainer, setHostGithub } from "./devcontainer.ts";

it.live("persists a revocation while another guest is waiting for its broker", () => {
  let catalog = "";
  return Effect.gen(function* () {
    const started = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    using _github = vi
      .spyOn(Docker, "prepareHostGithub")
      .mockImplementation(async (id, enabled) => ({
        catalog: (raw) => raw + id,
        commit: () =>
          enabled
            ? () => {
                started.resolve();
                return ready.promise;
              }
            : undefined,
      }));
    const pending = yield* setHostGithub
      .handler({ id: "first", enabled: true })
      .pipe(Effect.forkChild);
    yield* Effect.promise(() => started.promise);
    try {
      assert.strictEqual(yield* setHostGithub.handler({ id: "second", enabled: false }), true);
      assert.strictEqual(catalog, "firstsecond");
    } finally {
      ready.resolve();
    }
    yield* Fiber.join(pending);
  }).pipe(
    Effect.provideService(DesktopConnectionCatalogStore, {
      get: Effect.sync(() => Option.some(catalog)),
      set: (raw) =>
        Effect.sync(() => {
          catalog = raw;
          return true;
        }),
    }),
  );
});

it.live("keeps GitHub revoked across a failed reattach and desktop restart", () => {
  const id = "a".repeat(64);
  let writable = true;
  let catalog = "";
  return Effect.gen(function* () {
    // Occupy the saved port so restoration cannot launch a real backend.
    const listener = NodeNet.createServer();
    yield* Effect.promise(
      () => new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve)),
    );
    try {
      const address = listener.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP listener");
      const port = address.port;
      const host = "http://127.0.0.1:" + port;
      catalog = JSON.stringify({
        profiles: [{ httpBaseUrl: host }],
        devcontainers: [{ id, port, remotePort: 3773, github: true }],
      });
      const restart = () =>
        Effect.promise(() => Docker.restoreRoutes(catalog, "0.1.17", "/unused"));
      yield* restart();
      assert.deepStrictEqual(Docker.hostRoutes(), [{ id, host, github: true }]);
      using failed = vi.spyOn(Docker, "attach").mockRejectedValue(new Error("Backend unavailable"));
      const attempt = (github: boolean) => Effect.exit(attachDevcontainer.handler({ id, github }));
      assert.strictEqual((yield* attempt(false))._tag, "Failure");
      assert.strictEqual(failed.mock.calls.length, 1);
      Docker.closeAll();
      yield* restart();
      assert.deepStrictEqual(Docker.hostRoutes(), [{ id, host }]);
      assert.strictEqual((yield* attempt(true))._tag, "Failure");
      Docker.closeAll();
      yield* restart();
      assert.deepStrictEqual(Docker.hostRoutes(), [{ id, host }]);
      writable = false;
      assert.strictEqual((yield* attempt(true))._tag, "Failure");
      assert.strictEqual(failed.mock.calls.length, 2);
      assert.deepStrictEqual(Docker.hostRoutes(), [{ id, host }]);
    } finally {
      Docker.closeAll();
      listener.close();
    }
  }).pipe(
    Effect.provideService(DesktopEnvironment, {
      appVersion: "0.1.17",
    } as DesktopEnvironment["Service"]),
    Effect.provideService(DesktopConnectionCatalogStore, {
      get: Effect.sync(() => Option.some(catalog)),
      set: (raw) =>
        Effect.sync(() => {
          if (!writable) return false;
          catalog = raw;
          return true;
        }),
    }),
  );
});
