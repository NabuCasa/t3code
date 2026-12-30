import { isGatewayLanHost } from "@t3tools/shared/hostClassification";
import { useEffect, useState } from "react";
import { useGT } from "gt-react";
import type { DesktopBridge, GatewayCommand, GatewayState } from "@t3tools/contracts/ipc";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEnvironmentLabel } from "~/state/environments";
import { ensureLocalApi } from "../../localApi";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { QRCodeSvg } from "../ui/qr-code";
import { SettingsSection } from "./settingsLayout";

function EnvironmentName({ id }: { id: string }) {
  const label = useEnvironmentLabel(EnvironmentId.make(id));
  return <li>{label ?? id}</li>;
}

function PairingLink({ link, ip, hide }: { link: string; ip: string; hide: () => void }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <div data-broadcast-private className="flex flex-wrap items-center gap-4 rounded-lg border p-4">
      <QRCodeSvg value={link} size={212} level="M" marginSize={4} title={gt`Pairing QR code`} />
      <div className="min-w-48 flex-1 space-y-3">
        <strong>{gt`Private link for ${{ ip }}`}</strong>
        <p className="text-sm text-muted-foreground">{gt`Scan in Add environment or paste into Remote link. This grants access to current and future environments, including command execution.`}</p>
        <div className="flex gap-2">
          <Button onClick={() => copyToClipboard(link, undefined)}>
            {isCopied ? gt`Copied` : gt`Copy link`}
          </Button>
          <Button variant="outline" onClick={hide}>{gt`Hide`}</Button>
        </div>
      </div>
    </div>
  );
}

function confirmGatewayAction(message: string) {
  return ensureLocalApi().dialogs.confirm(message);
}

export function GatewaySettings({
  manage,
  confirmAction = confirmGatewayAction,
}: {
  confirmAction?: (message: string) => Promise<boolean>;
  manage: NonNullable<DesktopBridge["manageGateway"]>;
}) {
  const gt = useGT();
  const [state, setState] = useState<GatewayState>();
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [ip, setIp] = useState("");
  const [name, setName] = useState("");
  const [shown, setShown] = useState<{ ip: string; link: string }>();
  const [pollFailed, setPollFailed] = useState(false);
  const [failure, setFailure] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refresh live gateway sockets only while the settings page is open.
  useEffect(() => {
    if (busy) return;
    let disposed = false;
    let pending = false;
    const refresh = () => {
      if (pending) return;
      pending = true;
      void manage({ action: "status" })
        .then((next) => {
          pending = false;
          if (disposed) return;
          setPollFailed(false);
          setState(next);
        })
        .catch(() => {
          pending = false;
          if (!disposed) setPollFailed(true);
        });
    };
    refresh();
    const timer = window.setInterval(refresh, 4000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [manage, busy]);
  async function run(command: GatewayCommand) {
    if (busy) return;
    const target = "id" in command ? state?.devices.find((d) => d.id === command.id) : undefined;
    const label = target?.name || target?.ip || name.trim() || ip.trim();
    if (
      command.action === "revoke" &&
      !(await confirmAction(
        gt`Disconnect ${{ ip: label }} and block its gateway access? Revoke independent sessions on each host separately.`,
      ))
    )
      return;
    if (
      command.action === "rotate" &&
      !(await confirmAction(
        lan
          ? gt`Replace the pairing link for ${{ ip: label }}? The device will need the new link to reconnect.`
          : gt`Replace the pairing link for ${{ ip: label }}? Existing host sessions can reconnect over Tailscale. Use Revoke to block gateway access.`,
      ))
    )
      return;
    setBusy(true);
    setFailure(false);
    setShown(undefined);
    try {
      const { link, ...next } = await manage(command);
      setState(next);
      if (link) setShown({ ip: label, link });
      if (command.action === "add") {
        setAdding(false);
        setName("");
        setIp("");
      }
    } catch {
      setFailure(true);
    }
    setBusy(false);
  }
  const host = state?.host || address || state?.addresses[0] || "";
  const invalid = state?.error === "CONFIG";
  const lan = isGatewayLanHost(host);
  const duplicate = state?.devices.some((d) => (lan ? d.name === name.trim() : d.ip === ip.trim()));
  return (
    <SettingsSection
      title={gt`Desktop gateway`}
      titleAction={
        <Switch
          aria-label={gt`Enable desktop gateway`}
          checked={!!state?.enabled}
          disabled={busy || !state || invalid || !host}
          onCheckedChange={(enabled) =>
            void run(enabled ? { action: "enable", host } : { action: "disable" })
          }
        />
      }
    >
      <div className="space-y-3 px-3 py-3 text-sm sm:px-4">
        <p className="text-muted-foreground">{gt`Share this desktop’s connected environments with trusted devices. Use a separate private link for each device.`}</p>
        {(failure || pollFailed) && (
          <p
            role="alert"
            className="text-destructive"
          >{gt`Gateway request failed. Check the IP address, configuration and certificate.`}</p>
        )}
        {state && (
          <>
            {invalid ? (
              <p role="alert">{gt`The gateway configuration or certificate could not be loaded.`}</p>
            ) : !state.host ? (
              <div className="flex flex-wrap gap-2">
                {state.addresses.length
                  ? state.addresses.map((ip) => (
                      <Button
                        key={ip}
                        size="sm"
                        variant={ip === host ? "default" : "outline"}
                        aria-pressed={ip === host}
                        onClick={() => setAddress(ip)}
                      >
                        {ip}
                      </Button>
                    ))
                  : gt`No private IPv4 address available.`}
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <strong>
                    {state.ready
                      ? gt`Listening`
                      : state.enabled
                        ? (state.error ?? gt`Starting…`)
                        : gt`Off`}
                  </strong>
                  <span className="font-mono text-xs">{state.host}:47338</span>
                </div>
                {state.ready && (
                  <details>
                    <summary className="cursor-pointer">{gt`Available environments (${{ count: state.environments.length }})`}</summary>
                    <ul className="mt-2 grid gap-1 text-muted-foreground sm:grid-cols-2">
                      {state.environments.map((id) => (
                        <EnvironmentName key={id} id={id} />
                      ))}
                    </ul>
                  </details>
                )}
                <div className="flex items-center justify-between gap-2">
                  <strong>{gt`Authorized devices`}</strong>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !state.ready}
                    onClick={() => {
                      setAdding(!adding);
                      setShown(undefined);
                    }}
                  >
                    {adding ? gt`Cancel` : gt`Add device`}
                  </Button>
                </div>
                {adding && state.ready && (
                  <form
                    className="space-y-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void run({ action: "add", ip: ip.trim(), name });
                    }}
                  >
                    <div className="flex flex-wrap gap-2">
                      <Input
                        className="min-w-36 flex-1"
                        aria-label={gt`Device name`}
                        placeholder={gt`Device name`}
                        maxLength={64}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                      />
                      {!lan && (
                        <Input
                          className="min-w-36 flex-1"
                          aria-label={gt`Device IPv4 address`}
                          placeholder={gt`Device IPv4 address`}
                          required
                          value={ip}
                          onChange={(e) => setIp(e.target.value)}
                        />
                      )}
                      <Button
                        type="submit"
                        disabled={busy || !(lan ? name : ip).trim() || duplicate}
                      >{gt`Create link`}</Button>
                    </div>
                    {duplicate && <p>{gt`This device already has a link. Use Show link below.`}</p>}
                  </form>
                )}
                {state.devices.map((device) => (
                  <div className="flex flex-wrap items-center gap-2 border-t pt-3" key={device.id}>
                    <div className="mr-auto">
                      <div>{device.name || device.ip}</div>
                      <div className="text-xs text-muted-foreground">
                        {device.name && device.ip && device.ip + " · "}
                        {device.connected ? gt`Connected` : gt`Not connected`}{" "}
                        {lan && device.legacy && gt`Fixed IP until client upgrade`}
                      </div>
                    </div>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy || !state.ready}
                      onClick={() => void run({ action: "show", id: device.id })}
                    >{gt`Show link`}</Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy || !state.ready}
                      onClick={() => void run({ action: "rotate", id: device.id })}
                    >{gt`Regenerate`}</Button>
                    <Button
                      size="xs"
                      variant="destructive"
                      disabled={busy}
                      onClick={() => void run({ action: "revoke", id: device.id })}
                    >{gt`Revoke`}</Button>
                  </div>
                ))}
                {shown && state.ready && (
                  <PairingLink key={shown.ip} {...shown} hide={() => setShown(undefined)} />
                )}
              </>
            )}
          </>
        )}
      </div>
    </SettingsSection>
  );
}
