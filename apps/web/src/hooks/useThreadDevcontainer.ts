import {
  connectionRoutes,
  routeHttpBaseUrl,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useEffectEvent } from "react";
import { environmentCatalog } from "../connection/catalog";
import { useEnvironment, type EnvironmentPresentation } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";

export async function wakeDevcontainer(entry: ConnectionCatalogEntry) {
  if (!entry.enabled || !window.desktopBridge?.wakeDevcontainer) return false;
  const hosts = connectionRoutes(entry).flatMap((route) => {
    const url = routeHttpBaseUrl(route);
    return url?.startsWith("http://127.0.0.1:") ? [url.replace(/\/$/u, "")] : [];
  });
  // Let the existing environment diagnosis and retry UI handle startup failures.
  return hosts.length > 0 && window.desktopBridge.wakeDevcontainer(hosts).catch(() => false);
}

export function useRetrySavedEnvironment(environment: EnvironmentPresentation) {
  const retry = useAtomCommand(environmentCatalog.retryNow);
  return () => {
    void wakeDevcontainer(environment.entry).then(() => retry(environment.environmentId));
  };
}

export function useThreadDevcontainer(environmentId: EnvironmentId | null, thread: string | null) {
  const environment = useEnvironment(environmentId);
  const enabled = environment?.entry.enabled;
  const retry = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const wake = useEffectEvent(async () => {
    if (!environment || environment.connection.phase === "connected") return false;
    return wakeDevcontainer(environment.entry);
  });
  const reconnect = useEffectEvent(() => {
    if (environment && environment.connection.phase !== "connected")
      void retry(environment.environmentId);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Wake once on foreground navigation, never in response to a background disconnect.
  useEffect(() => {
    if (!enabled || !environmentId || !thread) return;
    let current = true;
    void wake().then((started) => {
      if (current && started) reconnect();
    });
    return () => {
      current = false;
    };
  }, [enabled, environmentId, thread]);
}
