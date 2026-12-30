import type { ConnectionCatalogDocument } from "../platform/storageDocument.ts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

import type { ConnectionCredential } from "./catalog.ts";
import type { ConnectionAttemptError } from "./model.ts";

export class ConnectionCredentialStore extends Context.Service<
  ConnectionCredentialStore,
  {
    readonly openGateway?: (host: string, pin: string, deviceKey: string) => Promise<number>;
    readonly gatewayDeviceKey?: (
      base: string,
      pin: string,
    ) => Effect.Effect<string | undefined, ConnectionAttemptError>;
    readonly gateways?: Effect.Effect<
      NonNullable<ConnectionCatalogDocument["desktopGateways"]>,
      ConnectionAttemptError
    >;
    readonly setGateway?: (
      base: string,
      code: string | null,
    ) => Effect.Effect<void, ConnectionAttemptError>;
    readonly get: (
      connectionId: string,
    ) => Effect.Effect<Option.Option<ConnectionCredential>, ConnectionAttemptError>;
    readonly put: (
      connectionId: string,
      credential: ConnectionCredential,
    ) => Effect.Effect<void, ConnectionAttemptError>;
    readonly remove: (connectionId: string) => Effect.Effect<void, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/connection/credentialStore/ConnectionCredentialStore") {}

export const make = (service: ConnectionCredentialStore["Service"]) =>
  ConnectionCredentialStore.of(service);
