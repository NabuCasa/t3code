import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { InboundAgentAccess } from "./InboundAgentAccess";
import { requestConfirmDialog } from "~/confirmDialog";
import type {
  DesktopDevcontainer,
  DesktopGrant,
  DesktopGithubAccess,
} from "@t3tools/contracts/ipc";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useId, useRef, useState } from "react";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Checkbox } from "../ui/checkbox";
import { Button } from "../ui/button";

export function useHostRoute(urls: readonly (string | null)[]) {
  const key = urls
    .filter((url) => url?.startsWith("http://127.0.0.1:"))
    .map((url) => url?.replace(/\/$/u, ""))
    .join("\n");
  const [match, setMatch] = useState<{ key: string; id: string } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Resolve saved loopback routes against the desktop process when the node changes.
  useEffect(() => {
    if (!key || !window.desktopBridge?.listHostRoutes) return;
    let current = true;
    void window.desktopBridge
      .listHostRoutes()
      .then((routes) => {
        const matches = routes.filter((route) => key.split("\n").includes(route.host));
        if (current)
          setMatch(matches.length === 1 && matches[0] ? { key, id: matches[0].id } : null);
      })
      .catch(() => {
        if (current) setMatch(null);
      });
    return () => {
      current = false;
    };
  }, [key]);
  return match?.key === key ? match.id : null;
}

export function McpChoices({
  grants,
  selected,
  disabled,
  change,
}: {
  grants: readonly DesktopGrant[] | null;
  selected: readonly DesktopGrant[];
  disabled: boolean;
  change: (next: readonly DesktopGrant[]) => void;
}) {
  const orchestration = grants?.find((g) => g.name === "t3-code");
  const m = useMessages();
  const gt = useGT();
  const permissionLabel = useId();
  const approved = selected.find((g) => g.pin === orchestration?.pin);
  const mode = approved?.access ?? "approval-required";
  const PermissionIcon = runtimeModeConfig[mode].icon;
  const servers = grants?.filter((g) => g.name !== "t3-code");
  const choice = (grant: DesktopGrant) => (
    <label key={grant.pin} className="mt-1 flex items-center gap-2 text-xs">
      <Checkbox
        checked={selected.some((g) => g.pin === grant.pin)}
        disabled={disabled}
        onCheckedChange={(checked) =>
          change(
            checked
              ? [...selected.filter((g) => g.name !== grant.name), grant]
              : selected.filter((g) => g.pin !== grant.pin),
          )
        }
      />
      {grant.name === "t3-code" ? <T>Share host orchestration</T> : <span>host-{grant.name}</span>}
      {grant.signedIn ? <span className="text-muted-foreground"> {gt`Signed in`}</span> : null}
    </label>
  );
  return (
    <>
      {orchestration ? (
        <div className="mb-3 space-y-1">
          {choice(orchestration)}
          {approved ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span id={permissionLabel}>
                <T>Maximum permissions</T>
              </span>
              <Select
                disabled={disabled}
                value={mode}
                onValueChange={(access) => {
                  if (access) change(selected.map((g) => (g === approved ? { ...g, access } : g)));
                }}
              >
                <SelectTrigger size="sm" aria-labelledby={permissionLabel}>
                  <PermissionIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <SelectValue>{m(runtimeModeConfig[mode].label)}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {runtimeModeOptions.map((value) => {
                    const option = runtimeModeConfig[value];
                    const Icon = option.icon;
                    return (
                      <SelectItem key={value} value={value}>
                        <span className="inline-flex items-center gap-1.5">
                          <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                          {m(option.label)}
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectPopup>
              </Select>
            </div>
          ) : null}
          {approved ? (
            <p className="text-xs text-muted-foreground">
              {m(runtimeModeConfig[mode].description)}
            </p>
          ) : null}
          <p className="text-xs text-muted-foreground">
            <T>
              Any process in this guest can read projects and threads, send messages and launch
              threads on this desktop and its linked machines. Start a new guest session to use
              host-t3-code.
            </T>
          </p>
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {grants === null ? (
          <T>Host MCP unavailable</T>
        ) : servers?.length ? (
          <T>
            Selections are saved for this environment. All processes in it can use selected MCP
            tools, including writes.
          </T>
        ) : (
          <T>Enable the MCP gateway and configure an HTTP or stdio server on this desktop.</T>
        )}
      </p>
      {servers?.map(choice)}
    </>
  );
}

export function HostAccess({
  runtimeId,
  environmentId,
}: {
  runtimeId: string;
  environmentId?: EnvironmentId;
}) {
  const refreshLinks = useRef<(() => void) | null>(null);
  const [host, setHost] = useState<string | null>(null);
  const gt = useGT();
  const [runtime, setRuntime] = useState<DesktopDevcontainer | null>(null);
  const [signing, setSigning] = useState<{ pin: string; active: boolean } | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Stop polling the desktop route once its automatic upgrade finishes.
  useEffect(() => {
    if (pendingId !== runtimeId) return;
    const timer = window.setInterval(() => {
      void window.desktopBridge
        ?.listHostRoutes?.()
        .then((routes) => {
          if (!routes.some((route) => route.id === runtimeId && route.upgradePending))
            setPendingId((previous) => (previous === runtimeId ? null : previous));
        })
        .catch(() => undefined);
    }, 10000);
    return () => window.clearInterval(timer);
  }, [pendingId, runtimeId]);
  const [savedGithub, setSavedGithub] = useState<DesktopGithubAccess>(false);
  const [choices, setChoices] = useState<readonly DesktopGrant[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [revision, reload] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the desktop broker when opened, refreshed, or after a permission update.
  useEffect(() => {
    let current = true;
    const bridge = window.desktopBridge;
    void Promise.all([
      bridge?.discoverDevcontainers?.().catch(() => []),
      bridge?.listHostMcp?.().catch(() => null),
      bridge?.listHostRoutes?.().catch(() => []),
    ])
      .then(([rows, grants, routes]) => {
        if (!current) return;
        const saved = routes?.find((route) => route.id === runtimeId);
        setHost(saved?.host ?? null);
        setPendingId(saved?.upgradePending ? runtimeId : null);
        setSavedGithub(saved?.github ?? false);
        setSigning(saved?.signing ? { pin: saved.signing, active: !!saved.signingActive } : null);
        setRuntime(rows?.find((row) => row.id === runtimeId) ?? null);
        setChoices(grants ?? null);
      })
      .catch((cause) => {
        if (current) setError(String(cause));
      })
      .finally(() => {
        if (current) setBusy(false);
      });
    return () => {
      current = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A refresh requests a new snapshot even when the runtime ID is unchanged.
  }, [runtimeId, revision]);
  async function update(action: () => Promise<boolean> | undefined) {
    setBusy(true);
    setError(null);
    try {
      if (!(await action())) setError(gt`Host access unavailable`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    reload((r) => r + 1);
  }
  const share = (next: readonly DesktopGrant[]) =>
    void update(() => window.desktopBridge?.shareHostMcp?.(runtimeId, next));
  return (
    <div className="space-y-3 py-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 break-all text-muted-foreground">
          {runtime?.workspace} · {runtimeId.slice(0, 12)}
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            setError(null);
            setBusy(true);
            refreshLinks.current?.();
            reload((r) => r + 1);
          }}
        >
          <T>Refresh</T>
        </Button>
      </div>
      {pendingId === runtimeId && window.desktopBridge?.upgradeDevcontainer ? (
        <div className="space-y-2">
          <p>
            <T>The T3 server will upgrade automatically when this devcontainer is idle.</T>
          </p>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void update(async () => {
                if (
                  !(await requestConfirmDialog(
                    gt`Upgrade the T3 server now? This interrupts active threads and background work in this devcontainer.`,
                  ))
                )
                  return true;
                return (await window.desktopBridge?.upgradeDevcontainer?.(runtimeId)) ?? false;
              })
            }
          >
            <T>Upgrade now</T>
          </Button>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="break-words text-destructive">
          {error}
        </p>
      ) : null}
      {environmentId && host ? (
        <InboundAgentAccess refreshRef={refreshLinks} environmentId={environmentId} host={host} />
      ) : null}
      {runtime ? (
        <div className="space-y-2">
          <McpChoices
            grants={choices}
            selected={runtime.shared ?? []}
            disabled={busy}
            change={share}
          />
          {runtime.shared
            ?.filter(
              (g) =>
                !runtime.activeMcp?.some((a) => a.pin === g.pin) ||
                !choices?.some((choice) => choice.pin === g.pin),
            )
            .map((grant) => (
              <div key={grant.pin} className="flex items-center gap-2 text-muted-foreground">
                <span>host-{grant.name}</span>
                {runtime.activeMcp?.some((a) => a.pin === grant.pin) ? (
                  <T>Connected</T>
                ) : (
                  <T>Saved · Not connected</T>
                )}
                {!choices?.some((g) => g.pin === grant.pin) ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => share(runtime.shared?.filter((g) => g.pin !== grant.pin) ?? [])}
                  >
                    <T>Remove</T>
                  </Button>
                ) : null}
              </div>
            ))}
        </div>
      ) : (
        <p>{busy ? <T>Waiting for the environment…</T> : gt`Host access unavailable`}</p>
      )}
      {runtime?.shared?.some((g) => g.name !== "t3-code") || (!runtime && !busy) ? (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => share(runtime?.shared?.filter((g) => g.name === "t3-code") ?? [])}
        >
          {runtime ? <T>Revoke host MCP</T> : <T>Revoke host MCP and orchestration</T>}
        </Button>
      ) : null}
      {(runtime ? !runtime.sandbox : signing) && window.desktopBridge?.setHostSigning ? (
        <div className="space-y-1">
          <label className="flex items-center gap-2">
            <Checkbox
              checked={!!signing}
              disabled={busy || (!signing && !runtime?.running)}
              onCheckedChange={(enabled) =>
                void update(async () => {
                  const bridge = window.desktopBridge;
                  if (!bridge?.setHostSigning || !bridge.getHostSigningIdentity) return false;
                  if (!enabled) return bridge.setHostSigning(runtimeId, "");
                  const identity = await bridge.getHostSigningIdentity();
                  if (
                    !(await requestConfirmDialog(
                      gt`Allow any process in this devcontainer to sign Git commits and tags as ${{ identity }}?`,
                    ))
                  )
                    return true;
                  return bridge.setHostSigning(runtimeId, identity);
                })
              }
            />
            <T>Sign Git commits and tags with desktop identity</T>
          </label>
          {signing ? (
            <p className="break-all text-muted-foreground">
              {signing.pin} · {signing.active ? gt`Connected` : <T>Saved · Not connected</T>}
            </p>
          ) : null}
        </div>
      ) : null}
      {(runtime ? !runtime.sandbox : savedGithub) && window.desktopBridge?.setHostGithub ? (
        <div className="space-y-1">
          <GithubAccess
            value={runtime?.github ?? savedGithub}
            owner={runtime?.githubOwner}
            disabled={busy}
            offline={!runtime?.running}
            change={(enabled) =>
              void update(() => window.desktopBridge?.setHostGithub?.(runtimeId, enabled))
            }
          />
          {(runtime?.github ?? savedGithub) === true ? (
            <p className="text-muted-foreground">
              <T>
                This container can read and retain your active GitHub token. Access is saved for
                this container ID.
              </T>
            </p>
          ) : null}
        </div>
      ) : null}
      {runtime?.ports?.length ? (
        <div>
          <p className="font-medium">
            <T>Forwarded ports</T>
          </p>
          {runtime.ports.map((port) => (
            <div key={port.remote} className="font-mono">
              {port.remote} → 127.0.0.1:{port.local}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function GithubAccess({
  value,
  owner,
  disabled,
  offline = false,
  change,
}: {
  value: DesktopGithubAccess;
  owner: string | undefined;
  disabled: boolean;
  offline?: boolean;
  change: (access: DesktopGithubAccess) => void;
}) {
  if (!owner && typeof value !== "string")
    return (
      <label className="flex items-center gap-2">
        <Checkbox
          checked={value}
          disabled={disabled || (offline && !value)}
          onCheckedChange={change}
        />
        <T>Share host GitHub CLI access</T>
      </label>
    );
  return (
    <div className="space-y-1">
      <label className="flex items-center gap-2">
        GitHub
        <select
          className="rounded border border-border bg-background px-2 py-1"
          disabled={disabled}
          value={value === true ? "cli" : value === false ? "off" : "owner:" + value}
          onChange={(event) => {
            const mode = event.currentTarget.value;
            change(mode === "cli" ? true : mode === "off" ? false : mode.slice(6));
          }}
        >
          <option value="off">
            <T>Disabled</T>
          </option>
          {typeof value === "string" && value !== owner ? (
            <option disabled value={"owner:" + value}>
              {value}
            </option>
          ) : null}
          {owner ? (
            <option value={"owner:" + owner} disabled={offline}>
              <T>Restricted token</T> · {owner}
            </option>
          ) : null}
          <option value="cli" disabled={offline}>
            <T>Share host GitHub CLI access</T>
          </option>
        </select>
      </label>
      {typeof value === "string" ? (
        <p className="text-muted-foreground">
          <T>
            This container can read and retain the token for all selected repositories. From the T3
            Code checkout root on the host, run
          </T>{" "}
          <code>scripts/t3-github-token.sh {value}</code>
        </p>
      ) : null}
    </div>
  );
}
