import "~/index.css";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import type { DesktopGrant } from "@t3tools/contracts/ipc";
import { HostAccess, useHostRoute } from "./HostAccess";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  connectSshEnvironment: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(
    async () => AsyncResult.success(undefined),
  ),
  connectPairing: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(async () =>
    AsyncResult.success(undefined),
  ),
  prepare: vi.fn(async () =>
    AsyncResult.success({
      url: "http://127.0.0.1:3773",
      desktopTunnel: true,
      access: "approval-required",
      pairingCode: "agent-code",
    }),
  ),
  link: vi.fn(async () => AsyncResult.success(undefined)),
  unlink: vi.fn(async () => AsyncResult.success({ removed: true, endedThere: true })),
  links: [] as unknown[],
  refresh: () => {},
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("~/connection/onboarding"), async (original) => ({
  ...(await original()),
  connectSshEnvironment: mocks.connectSshEnvironment as never,
  connectPairing: mocks.connectPairing as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: function useQuery(query: unknown) {
    const [links, setLinks] = useState(() => [...mocks.links]);
    return {
      data: query === "links" ? { links } : [],
      isPending: false,
      error: null,
      refresh: query === "links" ? () => setLinks([...mocks.links]) : mocks.refresh,
    };
  } as never,
}));
vi.mock(import("~/state/peerPairingCode"), async (original) => ({
  ...(await original()),
  prepareDesktopLink: mocks.prepare as never,
}));
vi.mock(import("~/state/peerLinks"), async (original) => {
  const trueAtom = (await import("effect/reactivity/Atom")).make(true);
  return {
    ...(await original()),
    peerLinkEnvironment: {
      list: () => "links",
      link: Object.assign(mocks.link, { permissionAtom: () => trueAtom }),
      unlink: Object.assign(mocks.unlink, { permissionAtom: () => trueAtom }),
    } as never,
  };
});
vi.mock(import("~/state/primaryEnvironment"), async (original) => {
  const actual = await original();
  const Atom = await import("effect/reactivity/Atom");
  const { EnvironmentId } = await import("@t3tools/contracts/baseSchemas");
  const service = EnvironmentId.make("service");
  return {
    ...actual,
    localEnvironmentIdAtom: actual.createLocalEnvironmentIdAtom({
      primaryEnvironmentIdAtom: Atom.make(null),
      hostEnvironmentIdAtom: Atom.make(service),
      catalogValueAtom: Atom.make({ entries: new Map([[service, null]]) }),
    }),
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => EnvironmentId.make("desktop"),
  useRelayEnvironmentDiscovery: (() => ({ environments: new Map() })) as never,
}));
vi.mock(import("~/state/server"), async (original) => ({
  ...(await original()),
  primaryServerKeybindingsAtom: (await import("effect/reactivity/Atom")).make([]) as never,
}));

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";

function Owner({ prefill = null }: { readonly prefill?: AddEnvironmentPrefill | null }) {
  const [open, setOpen] = useState(prefill !== null);
  const [error, setError] = useState<string | null>(null);
  return (
    <AppAtomRegistryProvider>
      <AddEnvironmentDialog
        open={open}
        prefill={prefill}
        routeTarget={null}
        error={error}
        savedEnvironments={[]}
        onOpenChange={setOpen}
        onErrorChange={setError}
      />
    </AppAtomRegistryProvider>
  );
}

function setup() {
  mocks.connectSshEnvironment.mockClear();
  mocks.connectPairing.mockClear();
  return stubGlobal("desktopBridge", {});
}

const remoteCard = () => page.getByRole("button", { name: /Remote link/ });
const sshCard = () => page.getByRole("button", { name: /^SSH/ });

async function openDialogOnSsh() {
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await userEvent.click(sshCard());
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "true");
}

async function expectDefaultModeAfterReopen() {
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await expect.element(remoteCard()).toHaveAttribute("aria-pressed", "true");
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByPlaceholder("backend.example.com")).toBeInTheDocument();
}

describe("AddEnvironmentDialog", () => {
  it("attaches only the selected container and passes the resulting code to pairing", async () => {
    mocks.connectPairing.mockClear();
    const pairing = { host: "http://127.0.0.1:47821", pairingCode: "test-code" };
    const attachDevcontainer = vi.fn(async (_id: string) => pairing);
    using _bridge = stubGlobal("desktopBridge", {
      discoverDevcontainers: async () => [
        {
          id: "a".repeat(64),
          folder: "/projects/tunnel",
          workspace: "/workspaces/tunnel",
          user: "vscode",
          running: true,
        },
        {
          id: "b".repeat(64),
          folder: "/projects/stopped",
          workspace: "/workspaces/stopped",
          user: "node",
          running: false,
        },
      ],
      attachDevcontainer,
    });
    await using _screen = await render(<Owner />);
    await userEvent.click(page.getByRole("button", { name: "Add environment" }));
    await userEvent.click(page.getByRole("button", { name: /Devcontainer/ }));
    await expect.element(page.getByRole("button", { name: "Start and attach" })).toBeVisible();
    expect(attachDevcontainer).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Attach", exact: true }));
    expect(attachDevcontainer).toHaveBeenCalledWith("a".repeat(64), false);
    await vi.waitFor(() => expect(mocks.connectPairing).toHaveBeenCalledWith(pairing));
  });

  it("ignores an older scan after returning to the picker and editing GitHub access", async () => {
    const row = {
      id: "e".repeat(64),
      folder: "/projects/current",
      workspace: "/workspaces/current",
      user: "vscode",
      running: true,
      github: true,
    };
    const first = Promise.withResolvers<(typeof row)[]>();
    const scan = vi.fn(async () => [row]).mockReturnValueOnce(first.promise);
    const attach = vi.fn(async () => ({
      host: "http://127.0.0.1:45678",
      pairingCode: "test-code",
    }));
    using _bridge = stubGlobal("desktopBridge", {
      discoverDevcontainers: scan,
      attachDevcontainer: attach,
    });
    await using _screen = await render(<Owner />);
    await userEvent.click(page.getByRole("button", { name: "Add environment" }));
    const picker = page.getByRole("button", { name: /Devcontainer/ });
    await userEvent.click(picker);
    await userEvent.click(remoteCard());
    await userEvent.click(picker);
    const checkbox = page.getByRole("checkbox", { name: "Share host GitHub CLI access" });
    await expect.element(checkbox).toBeChecked();
    await userEvent.click(checkbox);
    await expect.element(checkbox).not.toBeChecked();
    first.resolve([{ ...row, folder: "/projects/stale" }]);
    await userEvent.click(page.getByRole("button", { name: "Attach", exact: true }));
    expect(attach).toHaveBeenCalledWith(row.id, false);
  });

  it("selects an existing folder without creation and grants GitHub only on explicit attach", async () => {
    const row = {
      id: "d".repeat(64),
      folder: "/projects/pilot",
      workspace: "/workspaces/pilot",
      user: "vscode",
      running: true,
    };
    const create = vi.fn(async () => row);
    const sharing = Promise.withResolvers<boolean>();
    const share = vi.fn(() => sharing.promise);
    const grant = { name: "logs", pin: "pinned" };
    const attach = vi.fn(async (_id: string, _github: boolean) => ({
      host: "http://127.0.0.1:45678",
      pairingCode: "test-code",
    }));
    using _bridge = stubGlobal("desktopBridge", {
      discoverDevcontainers: async () => [row],
      openDevcontainerFolder: create,
      listHostMcp: async () => [grant],
      shareHostMcp: share,
      pickFolder: async () => row.folder,
      attachDevcontainer: attach,
    });
    await using _screen = await render(<Owner />);
    await userEvent.click(page.getByRole("button", { name: "Add environment" }));
    await userEvent.click(page.getByRole("button", { name: /Devcontainer/ }));
    await userEvent.click(page.getByRole("button", { name: "Open folder…" }));
    expect(create).not.toHaveBeenCalled();
    const checkbox = page.getByRole("checkbox", { name: "Share host GitHub CLI access" });
    await expect.element(checkbox).not.toBeChecked();
    (checkbox.element() as HTMLElement).focus();
    await userEvent.keyboard(" ");
    await expect.element(checkbox).toBeChecked();
    const mcp = page.getByRole("checkbox", { name: "host-logs" });
    (mcp.element() as HTMLElement).focus();
    await userEvent.keyboard(" ");
    await expect.element(mcp).toBeChecked();
    expect(share).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Attach", exact: true }));
    expect(attach).toHaveBeenCalledWith(row.id, true);
    await vi.waitFor(() => expect(share).toHaveBeenCalledWith(row.id, [grant]));
    await userEvent.keyboard("{Escape}");
    await expectDefaultModeAfterReopen();
    sharing.resolve(true);
    await expect.element(remoteCard()).toBeEnabled();
    await expect.element(sshCard()).toBeEnabled();
  });

  it("identifies host access by the matching loopback route only", async () => {
    using _bridge = stubGlobal("desktopBridge", {
      listHostRoutes: async () => [{ id: "box", host: "http://127.0.0.1:4000" }],
    });
    function Match() {
      const matched = useHostRoute(["https://other", "http://127.0.0.1:4000/"]);
      const unrelated = useHostRoute(["http://127.0.0.1:5000"]);
      return (
        <div>
          {matched}/{unrelated ?? "unrelated"}
        </div>
      );
    }
    await using _screen = await render(<Match />);
    await expect.element(page.getByText("box/unrelated")).toBeVisible();
  });

  it("keeps the pending upgrade on cancel and clears it after confirmation", async () => {
    let pending = true;
    using _bridge = stubGlobal("desktopBridge", {
      discoverDevcontainers: async () => [],
      listHostRoutes: async () => [
        { id: "guest", host: "http://127.0.0.1:4000", upgradePending: pending },
      ],
      upgradeDevcontainer: async (id: string) => {
        if (id !== "guest") return false;
        pending = false;
        return true;
      },
    });
    await using _screen = await render(
      <>
        <HostAccess runtimeId="guest" />
        <ConfirmDialogHost />
      </>,
    );
    const upgrade = page.getByRole("button", { name: "Upgrade now" });
    await userEvent.click(upgrade);
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await expect.element(upgrade).toBeEnabled();
    await userEvent.click(upgrade);
    await userEvent.click(page.getByRole("button", { name: "Confirm" }));
    await expect.element(upgrade).not.toBeInTheDocument();
    expect(pending).toBe(false);
  });

  it("revokes Git signing offline without touching GitHub", async () => {
    const update = vi.fn(async () => true);
    const github = vi.fn(async () => true);
    using _bridge = stubGlobal("desktopBridge", {
      discoverDevcontainers: async () => [],
      listHostRoutes: async () => [
        { id: "offline", host: "http://127.0.0.1:4000", signing: "pin", github: true },
      ],
      getHostSigningIdentity: async () => {
        throw new Error("No agent");
      },
      setHostSigning: update,
      setHostGithub: github,
    });
    await using _screen = await render(<HostAccess runtimeId="offline" />);
    const access = page.getByRole("checkbox", {
      name: "Sign Git commits and tags with desktop identity",
    });
    await expect.element(access).toBeChecked();
    await userEvent.click(access);
    expect(update).toHaveBeenCalledWith("offline", "");
    expect(github).not.toHaveBeenCalled();
  });

  it("can disable GitHub when Docker discovery fails", async () => {
    const update = vi.fn(async () => true);
    using _bridge = stubGlobal("desktopBridge", {
      discoverDevcontainers: async () => {
        throw new Error("offline");
      },
      listHostRoutes: async () => [{ id: "offline", host: "http://127.0.0.1:4000", github: true }],
      setHostGithub: update,
    });
    await using _screen = await render(<HostAccess runtimeId="offline" />);
    const access = page.getByRole("checkbox", { name: "Share host GitHub CLI access" });
    await expect.element(access).toBeChecked();
    await userEvent.click(access);
    expect(update).toHaveBeenCalledWith("offline", false);
  });

  it("revokes saved access by ID when a stopped sandbox is absent from discovery", async () => {
    const update = vi.fn(async () => true);
    using _bridge = stubGlobal("desktopBridge", {
      discoverDevcontainers: async () => [],
      shareHostMcp: update,
    });
    await using _screen = await render(<HostAccess runtimeId="stopped" />);
    await userEvent.click(page.getByRole("button", { name: "Revoke host MCP and orchestration" }));
    expect(update).toHaveBeenCalledWith("stopped", []);
  });

  it("shares only a selected host server and allows revoking it without reattaching", async () => {
    const grant = { name: "logs", pin: "pinned", signedIn: true };
    const control = { name: "t3-code", pin: "orchestration-v1:desktop" };
    let shared: readonly DesktopGrant[] = [{ name: "logs", pin: "anonymous" }];
    const update = vi.fn(async (_id: string, next: typeof shared) => {
      shared = next;
      return true;
    });
    const attach = vi.fn();
    using _bridge = stubGlobal("desktopBridge", {
      discoverDevcontainers: async () => [
        {
          id: "box",
          sandbox: "test",
          user: "agent",
          workspace: "/workspace",
          folder: "sbx · test",
          running: true,
          shared,
          activeMcp: shared,
        },
      ],
      attachDevcontainer: attach,
      listHostMcp: async () => [control, grant],
      shareHostMcp: update,
    });
    await using _screen = await render(<HostAccess runtimeId="box" />);
    const option = page.getByRole("checkbox", { name: "host-logs Signed in" });
    await expect.element(option).not.toBeChecked();
    // Signing in changes the offered pin. The existing anonymous pipe stays revocable.
    await userEvent.click(page.getByRole("button", { name: "Remove", exact: true }));
    expect(update).toHaveBeenLastCalledWith("box", []);
    await expect.element(option).toBeEnabled();
    (option.element() as HTMLElement).focus();
    await userEvent.keyboard(" ");
    await expect.element(option).toBeChecked();
    expect(update).toHaveBeenCalledWith("box", [grant]);
    const orchestration = page.getByRole("checkbox", { name: "Share host orchestration" });
    await expect.element(orchestration).not.toBeChecked();
    (orchestration.element() as HTMLElement).focus();
    await userEvent.keyboard(" ");
    await expect.element(orchestration).toBeChecked();
    expect(update).toHaveBeenLastCalledWith("box", [grant, control]);
    const ceiling = page.getByRole("combobox", { name: "Maximum permissions" });
    await expect.element(ceiling).toHaveTextContent("Supervised");
    (ceiling.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("option", { name: "Full access" })).toBeVisible();
    await userEvent.keyboard("{Home}{ArrowDown}{ArrowDown}{Enter}");
    await expect.element(ceiling).toHaveTextContent("Auto");
    expect(update).toHaveBeenLastCalledWith("box", [grant, { ...control, access: "auto" }]);
    await userEvent.click(page.getByRole("button", { name: "Revoke host MCP" }));
    await expect.element(option).not.toBeChecked();
    expect(update).toHaveBeenLastCalledWith("box", [{ ...control, access: "auto" }]);
    await expect.element(orchestration).toBeChecked();
    (orchestration.element() as HTMLElement).focus();
    await userEvent.keyboard(" ");
    await expect.element(orchestration).not.toBeChecked();
    expect(update).toHaveBeenLastCalledWith("box", []);
    expect(attach).not.toHaveBeenCalled();
  });

  it("defaults inbound access to supervised and pairs the selected guest at the chosen ceiling", async () => {
    const guest = EnvironmentId.make("guest");
    const host = "http://127.0.0.1:3773";
    using _bridge = stubGlobal("desktopBridge", {
      listHostRoutes: async () => [{ id: "box", host }],
    });
    mocks.prepare.mockResolvedValueOnce(
      AsyncResult.success({
        url: host,
        desktopTunnel: true,
        access: "full-access",
        pairingCode: "guest-code",
      }),
    );
    await using _screen = await render(<HostAccess environmentId={guest} runtimeId="box" />);
    const picker = page.getByRole("combobox", { name: "Maximum inbound permissions" });
    await expect.element(picker).toHaveTextContent("Supervised");
    await userEvent.click(picker);
    await userEvent.click(page.getByRole("option", { name: /Full access/ }));
    await userEvent.click(page.getByRole("button", { name: "Enable inbound access" }));
    expect(mocks.prepare).toHaveBeenCalledWith({
      environmentId: guest,
      input: { managedRoute: { host, access: "full-access" } },
    });
    expect(mocks.link).toHaveBeenCalledWith({
      environmentId: "service",
      input: {
        expectedEnvironmentId: guest,
        url: host,
        desktopTunnel: true,
        access: "full-access",
        pairingCode: "guest-code",
      },
    });
  });

  it("shows the saved inbound limit and can revoke it while the container is offline", async () => {
    const guest = EnvironmentId.make("guest");
    const host = "http://127.0.0.1:3773";
    using _bridge = stubGlobal("desktopBridge", {
      listHostRoutes: async () => [{ id: "box", host }],
    });
    mocks.links.push({
      environmentId: guest,
      label: "Box",
      urls: [host],
      access: "auto",
      status: "unreachable",
    });
    try {
      await using _screen = await render(
        <>
          <ConfirmDialogHost />
          <HostAccess environmentId={guest} runtimeId="box" />
        </>,
      );
      await expect
        .element(page.getByRole("combobox", { name: "Maximum inbound permissions" }))
        .toHaveTextContent("Auto");
      mocks.links[0] = {
        environmentId: guest,
        label: "Box",
        urls: [host],
        access: "approval-required",
        status: "reachable",
      };
      await userEvent.click(page.getByRole("button", { name: "Refresh" }));
      await expect
        .element(page.getByRole("combobox", { name: "Maximum inbound permissions" }))
        .toHaveTextContent("Supervised");
      await expect.element(page.getByText(/Supervised · Connected/)).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Revoke inbound access" }));
      await userEvent.click(page.getByRole("button", { name: "Confirm" }));
      await vi.waitFor(() =>
        expect(mocks.unlink).toHaveBeenCalledWith({
          environmentId: "service",
          input: { environmentId: guest },
        }),
      );
    } finally {
      mocks.links.length = 0;
    }
  });

  it("links only from the desktop with a separate agent code when selected", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    mocks.connectPairing.mockResolvedValueOnce(AsyncResult.success(vm) as never);
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "127.0.0.1:3773" }} />,
    );
    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "PAIRCODE");
    await userEvent.click(page.getByRole("checkbox", { name: /Allow desktop agents/ }));
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );
    await vi.waitFor(() =>
      expect(mocks.link).toHaveBeenCalledWith({
        environmentId: "desktop",
        input: {
          expectedEnvironmentId: vm,
          url: "http://127.0.0.1:3773",
          desktopTunnel: true,
          access: "approval-required",
          pairingCode: "agent-code",
        },
      }),
    );
  });

  it("pairs with a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "PAIRCODE");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await vi.waitFor(() => expect(mocks.connectPairing).toHaveBeenCalledOnce());
    expect(mocks.connectPairing.mock.calls[0]![0]).toMatchObject({ expectedEnvironmentId: vm });
  });

  it("connects over SSH to a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.click(sshCard());
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
    expect(mocks.connectSshEnvironment.mock.calls[0]![0]).toMatchObject({
      expectedEnvironmentId: vm,
    });
  });

  it("reopens on Remote link after adding an SSH environment", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );
    expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce();

    await expectDefaultModeAfterReopen();
  });
});
