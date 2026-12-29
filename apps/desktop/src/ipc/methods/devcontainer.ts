import { signingIdentity } from "../../devcontainer/signing.ts";
import {
  serializeCatalog,
  DesktopConnectionCatalogStore,
} from "../../app/DesktopConnectionCatalogStore.ts";
import * as Option from "effect/Option";
import { available } from "../../devcontainer/runtime.ts";
import {
  DesktopGithubAccessSchema,
  DesktopGrantSchema,
  DesktopDevcontainerSchema,
} from "@t3tools/contracts/ipc";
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

export const upgradeDevcontainer = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPGRADE_DEVCONTAINER,
  payload: Schema.String,
  result: Schema.Boolean,
  handler: (id) => Effect.tryPromise({ try: () => Docker.upgradeDevcontainer(id), catch: failure }),
});
export const wakeDevcontainer = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.WAKE_DEVCONTAINER,
  payload: Schema.Array(Schema.String),
  result: Schema.Boolean,
  handler: (hosts) =>
    Effect.tryPromise({ try: () => Docker.wakeDevcontainer(hosts), catch: failure }),
});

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
  payload: Schema.Struct({ id: Schema.String, github: DesktopGithubAccessSchema }),
  result: Schema.Struct({
    host: Schema.String,
    pairingCode: Schema.String,
    portSummary: Schema.String,
  }),
  handler: Effect.fn("desktop.devcontainer.attach")(function* ({ id, github }) {
    const environment = yield* DesktopEnvironment;
    if (Docker.isSavedDevcontainer(id))
      yield* saveAccess(() => Docker.prepareHostGithub(id, github, "attach"));
    const { grant, ...result } = yield* Effect.tryPromise({
      try: () => Docker.attach(id, environment.appVersion, github, environment.stateDir),
      catch: failure,
    });
    if (grant) yield* saveAccess(() => ({ validate: async () => grant }));
    return result;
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
// Only the read/modify/write needs the catalog lock. Both preparation and
// activation can wait on Docker, the host keyring, or a guest handshake.
const saveAccess = Effect.fn("desktop.hostAccess.save")(function* (
  prepare: () => {
    reduction?: ((raw: string) => string) | undefined;
    validate: () => Promise<{
      rollback?: () => Promise<void>;
      catalog: (raw: string) => string;
      commit: () => (() => Promise<void>) | undefined;
    }>;
  },
) {
  const store = yield* DesktopConnectionCatalogStore;
  const persist = Effect.fn("desktop.hostAccess.persist")(function* (
    catalog: (raw: string) => string,
    commit?: () => (() => Promise<void>) | undefined,
  ) {
    const raw = yield* store.get;
    if (Option.isNone(raw))
      return yield* new DevcontainerError({ message: "No saved environment." });
    const updated = yield* Effect.try({ try: () => catalog(raw.value), catch: failure });
    if (!(yield* store.set(updated)))
      return yield* new DevcontainerError({ message: "Could not save host access." });
    return yield* Effect.try({ try: () => commit?.(), catch: failure });
  });
  const staged = yield* Effect.try({ try: prepare, catch: failure });
  // Never restore revoked permissions if the replacement cannot be validated.
  if (staged.reduction)
    yield* serializeCatalog(persist(staged.reduction)).pipe(Effect.mapError(failure));
  const change = yield* Effect.tryPromise({ try: staged.validate, catch: failure });
  const start = yield* serializeCatalog(persist(change.catalog, change.commit)).pipe(
    Effect.mapError(failure),
    Effect.onError(() =>
      change.rollback
        ? Effect.promise(() => change.rollback!().catch(() => undefined))
        : Effect.void,
    ),
  );
  if (start) yield* Effect.tryPromise({ try: start, catch: failure });
  return true;
});
export const shareHostMcp = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SHARE_HOST_MCP,
  payload: Schema.Struct({ id: Schema.String, grants: Schema.Array(DesktopGrantSchema) }),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.mcp.share")(function* ({ id, grants }) {
    const env = yield* DesktopEnvironment;
    return yield* saveAccess(() => Docker.prepareHostMcp(env.stateDir, id, grants));
  }),
});
export const listHostRoutes = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LIST_HOST_ROUTES,
  payload: Schema.Void,
  result: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      host: Schema.String,
      github: Schema.optionalKey(DesktopGithubAccessSchema),
      signing: Schema.optionalKey(Schema.String),
      upgradePending: Schema.optionalKey(Schema.Boolean),
      signingActive: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  handler: () => Effect.sync(Docker.hostRoutes),
});
export const setHostGithub = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_HOST_GITHUB,
  payload: Schema.Struct({ id: Schema.String, enabled: DesktopGithubAccessSchema }),
  result: Schema.Boolean,
  handler: ({ id, enabled }) => saveAccess(() => Docker.prepareHostGithub(id, enabled)),
});

export const getHostSigningIdentity = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_HOST_SIGNING_IDENTITY,
  payload: Schema.Void,
  result: Schema.String,
  handler: () =>
    Effect.tryPromise({ try: async () => (await signingIdentity()).pin, catch: failure }),
});
export const setHostSigning = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_HOST_SIGNING,
  payload: Schema.Struct({ id: Schema.String, pin: Schema.String }),
  result: Schema.Boolean,
  handler: ({ id, pin }) => saveAccess(() => Docker.prepareHostSigning(id, pin)),
});
