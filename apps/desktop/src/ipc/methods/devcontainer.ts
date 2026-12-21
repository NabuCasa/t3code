import {
  serializeCatalog,
  DesktopConnectionCatalogStore,
} from "../../app/DesktopConnectionCatalogStore.ts";
import * as Option from "effect/Option";
import { available } from "../../devcontainer/runtime.ts";
import { DesktopGrantSchema, DesktopDevcontainerSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DesktopEnvironment } from "../../app/DesktopEnvironment.ts";
import * as Docker from "../../devcontainer/docker.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

class DevcontainerError extends Schema.TaggedError<DevcontainerError>()("DevcontainerError", {
  message: Schema.String,
}) {}
function failure(error: unknown) {
  return new DevcontainerError({
    message: error instanceof Error ? error.message : "Docker failed.",
  });
}

export const discoverDevcontainers = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.DISCOVER_DEVCONTAINERS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(DesktopDevcontainerSchema),
  handler: () => Effect.tryPromise({ try: Docker.discover, catch: failure }),
});

export const openDevcontainerFolder = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_DEVCONTAINER_FOLDER_CHANNEL,
  payload: Schema.String,
  result: DesktopDevcontainerSchema,
  handler: (folder) => Effect.tryPromise({ try: () => Docker.openFolder(folder), catch: failure }),
});

export const attachDevcontainer = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.ATTACH_DEVCONTAINER_CHANNEL,
  payload: Schema.Struct({ id: Schema.String, github: Schema.Boolean }),
  result: Schema.Struct({
    host: Schema.String,
    pairingCode: Schema.String,
    portSummary: Schema.String,
  }),
  handler: Effect.fn("desktop.devcontainer.attach")(function* ({ id, github }) {
    const environment = yield* DesktopEnvironment;
    return yield* Effect.tryPromise({
      try: () => Docker.attach(id, environment.appVersion, github),
      catch: failure,
    });
  }),
});
export const listHostMcp = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LIST_HOST_MCP,
  payload: Schema.Void,
  result: Schema.Array(DesktopGrantSchema),
  handler: Effect.fn("desktop.mcp.list")(function* () {
    const env = yield* DesktopEnvironment;
    return yield* Effect.tryPromise({ try: () => available(env.stateDir), catch: failure });
  }),
});
export const shareHostMcp = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SHARE_HOST_MCP,
  payload: Schema.Struct({ id: Schema.String, grants: Schema.Array(DesktopGrantSchema) }),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.mcp.share")(function* ({ id, grants }) {
    const env = yield* DesktopEnvironment;
    const store = yield* DesktopConnectionCatalogStore;
    Docker.reduceHostMcp(id, grants);
    const raw = yield* store.get.pipe(Effect.mapError(failure));
    if (Option.isNone(raw))
      return yield* new DevcontainerError({ message: "No saved environment." });
    const updated = yield* Effect.tryPromise({
      try: () => Docker.catalogWithMcp(raw.value, env.stateDir, id, grants),
      catch: failure,
    });
    if (!(yield* store.set(updated).pipe(Effect.mapError(failure))))
      return yield* new DevcontainerError({ message: "Could not save MCP access." });
    yield* Effect.tryPromise({
      try: () => Docker.setHostMcp(env.stateDir, id, grants),
      catch: failure,
    });
    return true;
  }, serializeCatalog),
});
export const listHostRoutes = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LIST_HOST_ROUTES,
  payload: Schema.Void,
  result: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      host: Schema.String,
      github: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  handler: () => Effect.sync(Docker.hostRoutes),
});
export const setHostGithub = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_HOST_GITHUB,
  payload: Schema.Struct({ id: Schema.String, enabled: Schema.Boolean }),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.github.share")(function* ({ id, enabled }) {
    const store = yield* DesktopConnectionCatalogStore;
    const update = (value: boolean) =>
      Effect.tryPromise({ try: () => Docker.setHostGithub(id, value), catch: failure });
    yield* update(enabled);
    return yield* Effect.gen(function* () {
      const raw = yield* store.get;
      if (Option.isNone(raw) || !(yield* store.set(Docker.withRoutes(raw.value))))
        return yield* new DevcontainerError({ message: "Could not save GitHub access." });
      return true;
    }).pipe(
      Effect.tapError(() => (enabled ? update(false).pipe(Effect.ignore) : Effect.void)),
      Effect.mapError(failure),
    );
  }, serializeCatalog),
});
