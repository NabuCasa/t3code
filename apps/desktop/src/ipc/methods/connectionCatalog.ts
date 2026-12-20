import { DesktopEnvironment } from "../../app/DesktopEnvironment.ts";
import { restoreRoutes, withRoutes } from "../../devcontainer/docker.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopConnectionCatalogStore from "../../app/DesktopConnectionCatalogStore.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as SshOnboardingClaims from "../SshOnboardingClaims.ts";

class RouteRestoreError extends Schema.TaggedError<RouteRestoreError>()("RouteRestoreError", {}) {}

export const getConnectionCatalog = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_CONNECTION_CATALOG_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.connectionCatalog.get")(function* () {
    const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
    const environment = yield* DesktopEnvironment;
    const raw = Option.getOrNull(yield* store.get);
    if (raw)
      yield* Effect.tryPromise({
        try: () => restoreRoutes(raw, environment.appVersion, environment.stateDir),
        catch: () => new RouteRestoreError({}),
      }).pipe(Effect.ignore);
    return raw;
  }, DesktopConnectionCatalogStore.serializeCatalog),
});

export const setConnectionCatalog = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_CONNECTION_CATALOG_CHANNEL,
  payload: Schema.Union([
    Schema.String,
    Schema.Struct({ catalog: Schema.String, sshTunnelClaim: Schema.String }),
  ]),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.connectionCatalog.set")(function* (input, event) {
    const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
    if (typeof input === "string") return yield* store.set(withRoutes(input));
    const renderer = event === undefined ? undefined : Electron.webContents.fromId(event.sender.id);
    return renderer === undefined
      ? false
      : yield* SshOnboardingClaims.save(
          renderer,
          input.sshTunnelClaim,
          store.set(withRoutes(input.catalog)),
        );
  }, DesktopConnectionCatalogStore.serializeCatalog),
});
