import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { useEffect, useState } from "react";
import { authEnvironment } from "~/state/auth";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { preparedConnectionsAtom, readPreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

export function DesktopGateway() {
  const [enabled, setEnabled] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the Electron gateway setting when the app window mounts.
  useEffect(() => {
    void window.desktopBridge
      ?.gatewayRoutes?.(null)
      .then((status) => setEnabled(status.configured))
      .catch(() => {});
  }, []);
  return enabled ? <GatewayRoutes /> : null;
}

function GatewayRoutes() {
  const ids = useConnectedEnvironmentIds();
  const prepared = useAtomValue(preparedConnectionsAtom(environmentIdsKey(ids)));
  const issue = useAtomCommand(authEnvironment.createPairingCredential, { reportFailure: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the native pairing listener bound to the currently connected hosts.
  useEffect(
    () =>
      window.desktopBridge?.onGatewayPair?.(async (environmentId) => {
        if (!ids.includes(environmentId) || !readPreparedConnection(environmentId)) return null;
        const result = await issue({ environmentId, input: {} });
        return result._tag === "Success" ? result.value.credential : null;
      }),
    [ids, issue],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish live endpoints to the Electron routing table.
  useEffect(() => {
    const routes = prepared.flatMap((item) =>
      Option.isSome(item)
        ? [
            {
              id: item.value.environmentId,
              base: item.value.httpBaseUrl,
              ssh: item.value.target._tag === "SshConnectionTarget",
            },
          ]
        : [],
    );
    void window.desktopBridge?.gatewayRoutes?.(routes);
  }, [prepared]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clear the native routing table when the authenticated view closes.
  useEffect(
    () => () => {
      void window.desktopBridge?.gatewayRoutes?.([]);
    },
    [],
  );
  return null;
}
