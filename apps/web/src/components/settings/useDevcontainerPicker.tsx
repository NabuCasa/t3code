import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { DesktopDevcontainer, DesktopGrant } from "@t3tools/contracts";
import { useState, type RefObject } from "react";
import { T, useGT, useMessages } from "gt-react";
import { requestConfirmDialog } from "~/confirmDialog";
import { Checkbox } from "../ui/checkbox";
import { Button } from "../ui/button";
import { Alert, AlertDescription } from "../ui/alert";
import { McpChoices } from "./HostAccess";

export function useDevcontainerPicker({
  handleAddSavedBackend,
  savedBackendSessionRef,
  onErrorChange,
  error,
  isAddingSavedBackend,
  attaching,
}: {
  handleAddSavedBackend: (container: DesktopDevcontainer) => Promise<void>;
  savedBackendSessionRef: RefObject<number>;
  onErrorChange: (error: string | null) => void;
  error: string | null;
  isAddingSavedBackend: boolean;
  attaching: string | null;
}) {
  const desktopBridge = window.desktopBridge;
  const m = useMessages();
  const gt = useGT();
  const [grants, setGrants] = useState<readonly DesktopGrant[] | null>(null);
  const [pendingGrants, setPendingGrants] = useState<Record<string, readonly DesktopGrant[]>>({});
  const [containers, setContainers] = useState<readonly DesktopDevcontainer[] | null>(null);
  const [openingFolder, setOpeningFolder] = useState(false);
  const discoverContainers = async () => {
    if (!desktopBridge?.discoverDevcontainers) return;
    const session = savedBackendSessionRef.current;
    setOpeningFolder(false);
    setContainers(null);
    setPendingGrants({});
    onErrorChange(null);
    try {
      const [rows, choices] = await Promise.all([
        desktopBridge.discoverDevcontainers(),
        desktopBridge.listHostMcp?.().catch(() => null),
      ]);
      if (session === savedBackendSessionRef.current) setGrants(choices ?? null);
      if (session === savedBackendSessionRef.current) setContainers(rows);
    } catch (cause) {
      if (session !== savedBackendSessionRef.current) return;
      setContainers([]);
      onErrorChange(thrownErrorMessage(cause, m) ?? gt`Could not list devcontainers.`);
    }
  };

  const chooseFolder = async (session: number) => {
    if (!desktopBridge?.openDevcontainerFolder) return;
    const folder = await desktopBridge.pickFolder();
    if (!folder || session !== savedBackendSessionRef.current) return;
    const matches = containers?.filter((c) => c.folder === folder);
    if (matches?.length === 1) {
      setContainers(matches);
      return;
    }
    if (
      !(await requestConfirmDialog(
        gt`Open ${{ folder }} as a devcontainer? If none exists, the Dev Container CLI will run this repository’s setup commands, including host commands. Only continue if you trust this repository.`,
      ))
    )
      return;
    if (session !== savedBackendSessionRef.current) return;
    const target = await desktopBridge.openDevcontainerFolder(folder);
    if (session === savedBackendSessionRef.current) setContainers([target]);
  };
  const openFolder = async () => {
    const session = savedBackendSessionRef.current;
    setOpeningFolder(true);
    onErrorChange(null);
    try {
      await chooseFolder(session);
    } catch (cause) {
      if (session === savedBackendSessionRef.current)
        onErrorChange(thrownErrorMessage(cause, m) ?? gt`Could not open devcontainer.`);
    }
    if (session === savedBackendSessionRef.current) setOpeningFolder(false);
  };

  const renderContainers = () => (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          <T>
            Choose a trusted container. T3 installs its server if needed and pairs over loopback.
            Existing containers are never rebuilt.
          </T>
        </p>
        {desktopBridge?.openDevcontainerFolder ? (
          <Button
            size="sm"
            variant="outline"
            disabled={openingFolder || isAddingSavedBackend || containers === null}
            onClick={() => void openFolder()}
          >
            {openingFolder ? gt`Opening…` : gt`Open folder…`}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          disabled={containers === null || isAddingSavedBackend || openingFolder}
          onClick={() => void discoverContainers()}
        >
          <T>Refresh</T>
        </Button>
      </div>
      {error ? (
        <Alert variant="error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {containers === null ? (
        <p>
          <T>Looking for devcontainers…</T>
        </p>
      ) : containers.length === 0 && !error ? (
        <p>
          <T>No supported devcontainers found.</T>
        </p>
      ) : null}
      <div className="max-h-72 divide-y overflow-y-auto">
        {containers?.map((container) => (
          <div key={container.id} className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0">
              <div className="break-all text-sm font-medium">{container.folder}</div>
              <div className="truncate text-xs text-muted-foreground">
                {container.user} · {container.workspace} · {container.id.slice(0, 12)}
              </div>
              {container.ports?.map((port) => (
                <div className="text-xs text-muted-foreground" key={port.remote}>
                  {port.remote} → 127.0.0.1:{port.local}
                </div>
              ))}
              {desktopBridge?.shareHostMcp && grants?.length ? (
                <div className="mt-2">
                  <McpChoices
                    grants={grants}
                    selected={pendingGrants[container.id] ?? container.shared ?? []}
                    disabled={isAddingSavedBackend || openingFolder}
                    change={(next) => setPendingGrants((old) => ({ ...old, [container.id]: next }))}
                  />
                </div>
              ) : null}
              {container.sandbox ? null : (
                <label className="mt-1 flex items-center gap-2 text-xs">
                  <Checkbox
                    checked={container.github === true}
                    disabled={isAddingSavedBackend || openingFolder}
                    onCheckedChange={(checked) => {
                      setContainers(
                        (current) =>
                          current?.map((row) =>
                            row.id === container.id ? { ...row, github: checked } : row,
                          ) ?? null,
                      );
                    }}
                  />
                  <T>Share host GitHub CLI access</T>
                </label>
              )}
              {container.github ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  <T>
                    Attaching lets this container read your active GitHub token. The choice is saved
                    for this container ID.
                  </T>
                </p>
              ) : null}
            </div>
            <Button
              size="sm"
              disabled={isAddingSavedBackend || openingFolder}
              onClick={() => void handleAddSavedBackend(container)}
            >
              {isAddingSavedBackend && attaching === container.id
                ? gt`Attaching…`
                : container.running
                  ? gt`Attach`
                  : gt`Start and attach`}
            </Button>
          </div>
        ))}
      </div>
    </div>
  );

  return { discoverContainers, renderContainers, pendingGrants };
}
