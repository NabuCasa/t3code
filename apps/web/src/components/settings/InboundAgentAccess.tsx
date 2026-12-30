import { useAtomValue } from "@effect/atom-react";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { T, useGT, useMessages } from "gt-react";
import { type Ref, useImperativeHandle, useState } from "react";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { prepareDesktopLink } from "~/state/peerPairingCode";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { Button } from "../ui/button";
import { LinkAccessPicker } from "./LinkAccessPicker";
import { useForgetPeerLink } from "./LinkedEnvironmentsSettings";

async function whileSaving(setSaving: (saving: boolean) => void, action: () => Promise<void>) {
  setSaving(true);
  try {
    await action();
  } finally {
    setSaving(false);
  }
}

type Target = { environmentId: EnvironmentId; host: string };
type Panel = Target & { refreshRef: Ref<() => void> };

export function InboundAgentAccess(target: Panel) {
  const desktop = useAtomValue(localEnvironmentIdAtom);
  return desktop && desktop !== target.environmentId ? (
    <DesktopLink desktop={desktop} {...target} />
  ) : null;
}

function DesktopLink({
  desktop,
  environmentId,
  host,
  refreshRef,
}: Panel & { desktop: EnvironmentId }) {
  const m = useMessages();
  const links = useEnvironmentQuery(
    peerLinkEnvironment.list({ environmentId: desktop, input: {} }),
    m,
  );

  useImperativeHandle(refreshRef, () => links.refresh, [links.refresh]);
  useLiveRefresh(
    () => {
      if (!links.isPending) links.refresh();
    },
    { key: `linked-environments:${desktop}`, intervalMs: null, refreshOnShow: true },
  );
  const current = links.data?.links.find((link) => link.environmentId === environmentId);
  return (
    <section className="space-y-2 border-b border-border/50 pb-3">
      <h4 className="font-medium">
        <T>Allow other trusted agents to work here</T>
      </h4>
      <p className="text-muted-foreground">
        <T>
          Desktop agents and containers with shared host orchestration can use this link. Their own
          permission limits still apply.
        </T>
      </p>
      {links.error ? (
        <p role="alert">{links.error}</p>
      ) : !links.data ? (
        <T>Loading linked environments…</T>
      ) : current && (current.urls.length !== 1 || current.urls[0] !== host) ? (
        <T>This link uses another route. Manage it in Linked environments.</T>
      ) : (
        <LinkForm
          key={JSON.stringify([desktop, environmentId, host, current?.access])}
          desktop={desktop}
          environmentId={environmentId}
          host={host}
          current={current}
        />
      )}
    </section>
  );
}

function ExistingLink({
  desktop,
  link,
  saving,
  setSaving,
}: {
  desktop: EnvironmentId;
  link: PeerLinkSummary;
  saving: boolean;
  setSaving: (saving: boolean) => void;
}) {
  const m = useMessages();
  const canUnlink = useAtomValue(peerLinkEnvironment.unlink.permissionAtom(desktop));
  const { forget } = useForgetPeerLink(desktop, link);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span>
        {m(accessConfig[link.access].label)} ·{" "}
        {link.status === "expired" ? (
          <T>Expired</T>
        ) : link.status === "reachable" ? (
          <T>Connected</T>
        ) : (
          <T>Unreachable</T>
        )}
      </span>
      {canUnlink ? (
        <Button
          size="sm"
          variant="outline"
          disabled={saving}
          onClick={() => whileSaving(setSaving, forget)}
        >
          <T>Revoke inbound access</T>
        </Button>
      ) : null}
    </div>
  );
}

function LinkForm({
  desktop,
  environmentId,
  host,
  current,
}: Target & { desktop: EnvironmentId; current: PeerLinkSummary | undefined }) {
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(desktop));
  const [access, setAccess] = useState<AuthMcpClientAccess>(current?.access ?? "approval-required");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prepare = useAtomCommand(prepareDesktopLink, { reportFailure: false });
  const link = useAtomCommand(peerLinkEnvironment.link, { reportFailure: false });
  const m = useMessages();
  const gt = useGT();
  async function save() {
    setError(null);
    const prepared = await prepare({ environmentId, input: { managedRoute: { host, access } } });
    if (prepared._tag === "Failure") {
      setError(atomCommandFailureMessage(prepared, m));
      return;
    }
    const result = await link({
      environmentId: desktop,
      input: { ...prepared.value, expectedEnvironmentId: environmentId },
    });
    if (result._tag === "Failure") setError(atomCommandFailureMessage(result, m));
  }
  return (
    <>
      {current ? (
        <ExistingLink desktop={desktop} link={current} saving={busy} setSaving={setBusy} />
      ) : null}
      {canLink ? (
        <>
          <LinkAccessPicker
            value={access}
            onChange={setAccess}
            disabled={busy}
            label={gt`Maximum inbound permissions`}
          />
          {error ? (
            <p role="alert" className="break-words text-destructive">
              {error}
            </p>
          ) : null}
          <Button size="sm" disabled={busy} onClick={() => whileSaving(setBusy, save)}>
            {current
              ? current.access === access
                ? gt`Renew link`
                : gt`Update inbound access`
              : gt`Enable inbound access`}
          </Button>
        </>
      ) : (
        <T>You need permission to manage desktop links.</T>
      )}
    </>
  );
}
