import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";
import { DesktopConnectionCatalogStore } from "../../app/DesktopConnectionCatalogStore.ts";
import * as Docker from "../../devcontainer/docker.ts";
import { setHostGithub } from "./devcontainer.ts";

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
