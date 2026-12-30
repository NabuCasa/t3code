import { makeSocketOwnerCheck } from "../../connectionOwner.ts";
import { makeGatewayBridges } from "../../ssh/PinnedGateway.ts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { GatewayCommand, GatewayState } from "@t3tools/contracts/ipc";
import { DesktopEnvironment } from "../../app/DesktopEnvironment.ts";
import { makeGatewayManager } from "../../ssh/GatewayManager.ts";

import * as Schema from "effect/Schema";
import * as Electron from "electron";
import { gatewayOrigin, type Forward } from "../../ssh/DesktopGateway.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as Channels from "../channels.ts";

function pair(renderer: Electron.WebContents, id: string) {
  return new Promise<string | null>((resolve) => {
    const { port1, port2 } = new Electron.MessageChannelMain();
    const finish = (result: unknown) => {
      clearTimeout(timer);
      port1.close();
      resolve(typeof result === "string" ? result : null);
    };
    // oxlint-disable-next-line effecttsgo/global-timers -- Bound the lifetime of this one-shot Electron reply port.
    const timer = setTimeout(() => finish(null), 15000);
    port1.once("message", (event) => finish(event.data));
    port1.start();
    renderer.postMessage(Channels.GATEWAY_PAIR, id, [port2]);
  });
}

export const installDesktopGateway = Effect.fn("desktop.gateway.install")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const bridges = makeGatewayBridges(yield* makeSocketOwnerCheck);
  yield* Effect.addFinalizer(() => Effect.sync(bridges.close));
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.OPEN_PINNED_GATEWAY,
      payload: Schema.Struct({ host: Schema.String, pin: Schema.String, deviceKey: Schema.String }),
      result: Schema.Number,
      handler: ({ host, pin, deviceKey }) =>
        Effect.tryPromise({ try: () => bridges.open(host, pin, deviceKey), catch: () => 0 }).pipe(
          Effect.orElseSucceed(() => 0),
        ),
    }),
  );
  const path = yield* Config.String("T3_DESKTOP_GATEWAY_CONFIG").pipe(
    Effect.orElseSucceed(() => ""),
  );
  const env = yield* DesktopEnvironment;
  let routes: Forward[] = [];
  let owner: Electron.WebContents | undefined;
  const manager = yield* Effect.promise(() =>
    makeGatewayManager(path || env.path.join(env.stateDir, "desktop-gateway.json"), () =>
      owner && !owner.isDestroyed() && !owner.isCrashed() ? routes : [],
    ),
  );
  const { status, reconcile } = manager;
  yield* Effect.addFinalizer(() => Effect.sync(manager.close));
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.MANAGE_GATEWAY,
      payload: GatewayCommand,
      result: GatewayState,
      handler: (command) =>
        Effect.tryPromise({
          try: () => manager.run(command),
          catch: () => "Gateway operation failed" as const,
        }),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.GATEWAY_ROUTES,
      payload: Schema.NullOr(
        Schema.Array(
          Schema.Struct({ id: Schema.String, base: Schema.String, ssh: Schema.Boolean }),
        ),
      ),
      result: Schema.Struct({
        configured: Schema.Boolean,
        ready: Schema.Boolean,
        bindError: Schema.NullOr(Schema.String),
      }),
      handler: (input, event) =>
        Effect.sync(() => {
          if (!event) return status();
          if (!input) return status();
          const renderer = Electron.webContents.fromId(event.sender.id);
          if (!renderer) return status();
          if (owner !== renderer) {
            owner = renderer;
            const clear = () => {
              renderer.off("did-navigate", clear);
              renderer.off("render-process-gone", clear);
              renderer.off("destroyed", clear);
              if (owner === renderer) {
                owner = undefined;
                routes = [];
                reconcile();
              }
            };
            renderer.once("did-navigate", clear);
            renderer.once("render-process-gone", clear);
            renderer.once("destroyed", clear);
          }
          routes = input.flatMap(({ id, base }) => {
            if (!/^[\w-]{1,128}$/.test(id)) return [];
            const origin = gatewayOrigin(base);
            return origin ? [{ id, origin, pair: () => pair(renderer, id) }] : [];
          });
          reconcile();
          return status();
        }),
    }),
  );
});
