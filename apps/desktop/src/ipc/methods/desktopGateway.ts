import { makeGatewayBridges } from "../../ssh/PinnedGateway.ts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import {
  createDesktopGateway,
  listenForGateway,
  gatewayOrigin,
  validGateway,
  type Forward,
} from "../../ssh/DesktopGateway.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as Channels from "../channels.ts";

const settings = Schema.fromJsonString(
  Schema.Struct({
    host: Schema.String,
    cert: Schema.String,
    key: Schema.String,
    clients: Schema.Array(Schema.Struct({ ip: Schema.String, secret: Schema.String })),
  }),
);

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
  const bridges = makeGatewayBridges();
  yield* Effect.addFinalizer(() => Effect.sync(bridges.close));
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.OPEN_PINNED_GATEWAY,
      payload: Schema.Struct({ host: Schema.String, pin: Schema.String }),
      result: Schema.Number,
      handler: ({ host, pin }) =>
        Effect.tryPromise({ try: () => bridges.open(host, pin), catch: () => 0 }).pipe(
          Effect.orElseSucceed(() => 0),
        ),
    }),
  );
  const path = yield* Config.String("T3_DESKTOP_GATEWAY_CONFIG").pipe(
    Effect.orElseSucceed(() => ""),
  );
  const clients = new Map<string, string>();
  let ready = false;
  let bindError: string | null = null;
  const status = () => ({ configured: clients.size > 0, ready, bindError });
  let reconcile: (() => void) | undefined;
  let routes: Forward[] = [];
  let owner: Electron.WebContents | undefined;
  if (path) {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* fs
      .readFileString(path)
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(settings)), Effect.option);
    if (Option.isSome(config)) {
      const value = config.value;
      const devices = value.clients;
      const tls = yield* Effect.all({
        cert: fs.readFileString(value.cert),
        key: fs.readFileString(value.key),
      }).pipe(Effect.option);
      if (
        Option.isSome(tls) &&
        devices.length &&
        devices.every((d) => validGateway(value.host, d.ip, d.secret))
      ) {
        const created = yield* Effect.try({
          try: () =>
            createDesktopGateway({
              tls: tls.value,
              clients,
              active: () => (owner && !owner.isDestroyed() && !owner.isCrashed() ? routes : []),
            }),
          catch: () => "Invalid gateway certificate",
        }).pipe(Effect.option);
        if (Option.isSome(created)) {
          const gateway = created.value;
          for (const device of devices) clients.set(device.ip, device.secret);
          reconcile = gateway.reconcile;
          const run = Effect.runSyncWith(yield* Effect.context<never>());
          const stop = listenForGateway(gateway.server, value.host, (code) => {
            ready = code === null;
            if (code && code !== bindError)
              run(Effect.logError("Could not start desktop gateway.", { code }));
            bindError = code;
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              stop();
              gateway.close();
            }),
          );
        }
      }
    }
    if (!clients.size) yield* Effect.logWarning("Invalid desktop gateway configuration.");
  }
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
          if (!clients.size || !event) return status();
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
                reconcile?.();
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
          reconcile?.();
          return status();
        }),
    }),
  );
});
