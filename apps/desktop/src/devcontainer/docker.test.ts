// oxlint-disable effecttsgo/node-builtin-import -- Exercise the installed Perl wrapper against a temporary Unix socket and a stub CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeUtil from "node:util";
/* oxlint-enable effecttsgo/node-builtin-import */
import * as NodeProcess from "node:process";
import * as NodeModule from "node:module";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Match the child process stderr stream used by the relay.
import * as NodeStream from "node:stream";
import * as NodeNet from "node:net";
import * as Signing from "./signing.ts";
import { clearSigning } from "./signing.ts";
import * as Github from "./github.ts";
import * as Runtime from "./runtime.ts";
import { describe, it, expect, vi } from "vite-plus/test";
import {
  attach,
  finishRouteSave,
  hostRoutes,
  prepareHostMcp,
  prepareHostSigning,
  restoreRoutes,
  upgradeDevcontainer,
  wakeDevcontainer,
  closeAll,
  prepareHostGithub,
  eligibleGrants,
  configuredPorts,
  parseContainer,
  withRoutes,
} from "./docker.ts";

it("waits for a complete relay line across reads and rejects truncated handshakes", async () => {
  const stderr = new NodeStream.PassThrough();
  const connected = Runtime.connected(stderr);
  stderr.write("con");
  stderr.write("nected");
  stderr.end("\n");
  await connected;
  const truncated = new NodeStream.PassThrough();
  const failed = Runtime.connected(truncated);
  truncated.end("connected");
  await expect(failed).rejects.toThrow();
});

describe("devcontainer discovery", () => {
  const row = {
    id: "a".repeat(64),
    folder: "/projects/app",
    user: "root",
    state: "exited",
    started: "",
    metadata: JSON.stringify([{ remoteUser: "node" }, { remoteUser: "vscode" }]),
    mounts: [{ Source: "/projects/app", Destination: "/workspaces/app" }],
  };
  function mockRunningContainer(initialState = "running") {
    let state = initialState;
    const childProcess = NodeProcess.getBuiltinModule("child_process");
    const docker = vi
      .spyOn(childProcess, "execFile")
      .mockImplementation((_cmd, args, _options, done) => {
        if (!done || !Array.isArray(args)) throw new Error("Unexpected Docker command");
        if (args[0] === "start") state = "running";
        done(
          null,
          args[0] === "ps"
            ? row.id
            : JSON.stringify({
                ...row,
                state,
                metadata: JSON.stringify([{ forwardPorts: [3000] }]),
              }),
          "",
        );
        return new childProcess.ChildProcess();
      });
    NodeModule.syncBuiltinESMExports();
    return docker;
  }
  it("starts a saved container once on thread demand and never stops it", async () => {
    const listener = NodeNet.createServer();
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const { port } = address;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    const host = "http://127.0.0.1:" + port;
    const raw = JSON.stringify({
      profiles: [{ httpBaseUrl: host }],
      devcontainers: [{ id: row.id, port, remotePort: 3773 }],
    });
    const docker = mockRunningContainer("exited");
    using _boxes = vi.spyOn(Runtime, "sandboxes").mockResolvedValue([]);
    using launch = vi.spyOn(Runtime, "execute").mockResolvedValue('{"remotePort":3773}');
    const commands = () => docker.mock.calls.map((call) => call[1]);
    try {
      await restoreRoutes(raw, "0.1.17", "");
      await vi.waitFor(() =>
        expect(commands()).toContainEqual(expect.arrayContaining(["inspect"])),
      );
      expect(await wakeDevcontainer(["http://127.0.0.1:1"])).toBe(false);
      expect(launch).not.toHaveBeenCalled();
      expect(commands()).not.toContainEqual(["start", row.id]);
      expect(await Promise.all([wakeDevcontainer([host]), wakeDevcontainer([host])])).toEqual([
        true,
        true,
      ]);
      expect(launch).toHaveBeenCalledOnce();
      expect(await wakeDevcontainer([host])).toBe(true);
      closeAll();
      expect(await wakeDevcontainer([host])).toBe(false);
      expect(commands().filter((args) => Array.isArray(args) && args[0] === "start")).toEqual([
        ["start", row.id],
      ]);
      expect(commands()).not.toContainEqual(expect.arrayContaining(["stop"]));
    } finally {
      closeAll();
      docker.mockRestore();
      NodeModule.syncBuiltinESMExports();
    }
  });
  it("preserves signing defaults when a replacement port fails to attach", async () => {
    const listener = NodeNet.createServer();
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const { port } = address;
    const raw = JSON.stringify({
      profiles: [{ httpBaseUrl: "http://127.0.0.1:" + port }],
      devcontainers: [{ id: row.id, port, remotePort: 3773, signing: "pin" }],
    });
    const docker = mockRunningContainer();
    using _boxes = vi.spyOn(Runtime, "sandboxes").mockResolvedValue([]);
    using _archive = vi.spyOn(Runtime, "guestArchive").mockResolvedValue("archive");
    using _install = vi.spyOn(Runtime, "install").mockResolvedValue("launch");
    using launch = vi.spyOn(Runtime, "execute").mockRejectedValue(new Error("launch failed"));
    try {
      await restoreRoutes(raw, "0.1.17", "");
      await expect(attach(row.id, "0.1.17")).rejects.toThrow("launch failed");
      const script = String(launch.mock.calls[0]![2]);
      expect(script).toContain("signing.config");
      expect(script).not.toContain(clearSigning);
      expect(JSON.parse(withRoutes(raw)).devcontainers[0].signing).toBe("pin");
    } finally {
      listener.close();
      closeAll();
      docker.mockRestore();
      NodeModule.syncBuiltinESMExports();
    }
  });
  it.skipIf(NodeProcess.platform === "win32")(
    "pairs through the retained guest and retries after a slow catalog save",
    async () => {
      const home = await NodeFSP.mkdtemp("/tmp/t3-pair-");
      const state = home + "/.t3/ssh-launch/devcontainer";
      // /proc exposes the physical executable path even when /tmp is a symlink.
      const retained = (await NodeFSP.realpath(home)) + "/.t3/runtime/pilot/old";
      const docker = mockRunningContainer();
      using _boxes = vi.spyOn(Runtime, "sandboxes").mockResolvedValue([]);
      using _archive = vi.spyOn(Runtime, "guestArchive").mockResolvedValue("archive");
      using _install = vi.spyOn(Runtime, "install").mockResolvedValue("launch");
      using _probe = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => Response.json({ environmentId: "guest" }));
      using _execute = vi
        .spyOn(Runtime, "execute")
        .mockResolvedValueOnce('{"remotePort":3773,"upgradePending":true}')
        .mockImplementation(async (_target, _args, input) =>
          NodeChildProcess.execFileSync("sh", ["-s"], {
            encoding: "utf8",
            env: { HOME: home },
            input: `readlink() { test "$1" = /proc/42/exe && echo "${retained}/t3"; }
${input}`,
          }),
        );
      try {
        await NodeFSP.mkdir(state, { recursive: true });
        await NodeFSP.mkdir(retained, { recursive: true });
        await NodeFSP.writeFile(state + "/pid", "42");
        await NodeFSP.writeFile(
          state + "/run-t3.sh",
          "#!/bin/sh\necho 'Pending migrations' >&2; exit 1",
          { mode: 0o700 },
        );
        await NodeFSP.writeFile(
          retained + "/t3",
          `#!/bin/sh
set -eu
test "$T3CODE_MCP_GUEST" = 1
case "$1 $2" in
  "project add") touch "$HOME/added"; echo "An active project already exists for '$PWD'." >&2; exit 1;;
  "auth pairing") test -f "$HOME/added" && echo '{"credential":"retained"}';;
  *) exit 1;;
esac`,
          { mode: 0o700 },
        );
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { host, pairingCode } = await attach(row.id, "0.1.18");
        expect(pairingCode).toBe("retained");
        const catalog = withRoutes(JSON.stringify({ profiles: [{ httpBaseUrl: host }] }));
        await vi.advanceTimersByTimeAsync(65000);
        expect(_install).toHaveBeenCalledOnce();
        finishRouteSave(catalog, true);
        expect(hostRoutes()[0]?.upgradePending).toBe(true);
        _execute.mockResolvedValueOnce('{"remotePort":3774}');
        await vi.advanceTimersByTimeAsync(60000);
        expect(_install).toHaveBeenCalledTimes(2);
        expect(hostRoutes()[0]?.upgradePending).toBeUndefined();
      } finally {
        closeAll();
        vi.useRealTimers();
        docker.mockRestore();
        NodeModule.syncBuiltinESMExports();
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    },
  );
  it.each([true, false])(
    "rechecks deferred guests without starting Docker (force %s)",
    async (force) => {
      const listener = NodeNet.createServer();
      await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
      const address = listener.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP listener");
      const { port } = address;
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      const raw = JSON.stringify({
        profiles: [{ httpBaseUrl: "http://127.0.0.1:" + port }],
        devcontainers: [{ id: row.id, port, remotePort: 3773, pilot: true }],
      });
      const docker = mockRunningContainer();

      using install = vi.spyOn(Runtime, "install").mockResolvedValue("launch");
      using execute = vi
        .spyOn(Runtime, "execute")
        .mockResolvedValueOnce('{"remotePort":3773,"upgradePending":true}')
        .mockResolvedValue('{"remotePort":3774}');
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await restoreRoutes(raw, "0.1.18", "");
        await vi.waitFor(() => expect(hostRoutes()[0]?.upgradePending).toBe(true));
        if (force) expect(await upgradeDevcontainer(row.id)).toBe(true);
        else await vi.advanceTimersByTimeAsync(60000);
        await vi.waitFor(() => expect(hostRoutes()[0]?.upgradePending).toBeUndefined());
        await vi.advanceTimersByTimeAsync(60000);
        expect(install.mock.calls.map((call) => call[2])).toEqual([false, force]);
        expect(execute).toHaveBeenCalledTimes(2);
        expect(docker.mock.calls.some((call) => call[1]?.[0] === "start")).toBe(false);
      } finally {
        closeAll();
        vi.useRealTimers();
        docker.mockRestore();
        NodeModule.syncBuiltinESMExports();
      }
    },
  );
  it("waits for recovery cleanup and installs signing defaults before saving approval", async () => {
    const listener = NodeNet.createServer();
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const { port } = address;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    const raw = JSON.stringify({
      profiles: [{ httpBaseUrl: "http://127.0.0.1:" + port }],
      devcontainers: [{ id: row.id, port, remotePort: 3773 }],
    });
    const docker = mockRunningContainer();
    const recovery = Promise.withResolvers<string>();
    using _boxes = vi.spyOn(Runtime, "sandboxes").mockResolvedValue([]);
    using _archive = vi.spyOn(Runtime, "guestArchive").mockResolvedValue("archive");
    using execute = vi
      .spyOn(Runtime, "execute")
      .mockReturnValueOnce(recovery.promise)
      .mockResolvedValue("");
    using identity = vi
      .spyOn(Signing, "signingIdentity")
      .mockResolvedValueOnce({ name: "Test", email: "test@example.org", key: "test", pin: "pin" })
      .mockRejectedValue(new Error("agent locked"));
    try {
      await restoreRoutes(raw, "0.1.17", "");
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
      expect(execute.mock.calls[0]![2]).toContain(clearSigning);
      const approval = prepareHostSigning(row.id, "pin").validate();
      await vi.waitFor(() => expect(identity).toHaveBeenCalledOnce());
      await new Promise<void>((resolve) => NodeProcess.nextTick(resolve));
      expect(execute).toHaveBeenCalledTimes(1);
      recovery.resolve('{"remotePort":3773}');
      const change = await approval;
      expect(execute.mock.calls[1]![1]).toEqual(Signing.prepareSigningArgs);
      expect(JSON.parse(change.catalog(raw)).devcontainers[0].signing).toBe("pin");
      await expect(change.commit()!()).rejects.toThrow("agent locked");
      expect(hostRoutes()[0]).toMatchObject({ signing: "pin", signingActive: false });
    } finally {
      recovery.resolve("");
      closeAll();
      docker.mockRestore();
      NodeModule.syncBuiltinESMExports();
    }
  });
  it("shares one GitHub setup across a retry and recovery, disposing it on revocation", async () => {
    const listener = NodeNet.createServer();
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    const port = address.port;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    const apps = [{ remotePort: 3000, port }];
    const saved = JSON.stringify({
      profiles: [{ httpBaseUrl: "http://127.0.0.1:" + port }],
      devcontainers: [{ id: row.id, port, remotePort: 3773, github: true, apps }],
    });
    const docker = mockRunningContainer();
    using _boxes = vi.spyOn(Runtime, "sandboxes").mockResolvedValue([]);
    using _archive = vi.spyOn(Runtime, "guestArchive").mockResolvedValue("archive");
    using launch = vi.spyOn(Runtime, "execute").mockResolvedValue('{"remotePort":3773}');
    const pending = Promise.withResolvers<() => void>();
    using share = vi
      .spyOn(Github, "shareGithub")
      .mockRejectedValueOnce(new Error("offline"))
      .mockReturnValue(pending.promise);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await restoreRoutes(saved, "0.1.17", "/unused");
      await vi.advanceTimersByTimeAsync(30000);
      expect(share).toHaveBeenCalledTimes(2);
      await restoreRoutes(saved, "0.1.17", "/unused");
      await vi.advanceTimersByTimeAsync(0);
      expect(launch).toHaveBeenCalledTimes(2);
      const [, args, script] = launch.mock.calls[0]!;
      expect(args).toEqual(["sh", "-s", "--", "devcontainer", "app · Devcontainer"]);
      expect(String(script)).toContain(
        'export T3CODE_ENVIRONMENT_LABEL="${T3CODE_ENVIRONMENT_LABEL:-$2}"',
      );
      expect(share).toHaveBeenCalledTimes(2);
      expect(JSON.parse(withRoutes(saved)).devcontainers[0].apps).toEqual(apps);
      const attaching = attach(row.id, "0.1.17", true);
      await vi.advanceTimersByTimeAsync(0);
      const enabling = await prepareHostGithub(row.id, true).validate();
      const disable = await prepareHostGithub(row.id, false).validate();
      expect(JSON.parse(disable.catalog(saved)).devcontainers[0].github).toBe(false);
      disable.commit();
      expect(() => enabling.commit()).toThrow("Host access changed");
      const stop = vi.fn();
      pending.resolve(stop);
      await expect(attaching).rejects.toThrow("GitHub access changed");
      expect(share).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(stop).toHaveBeenCalledTimes(1);

      // A fresh reattach can prepare the backend without granting it a token.
      using _install = vi.spyOn(Runtime, "install").mockResolvedValue("launch");
      using _probe = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => Response.json({ environmentId: "guest" }));
      launch.mockResolvedValue('{"remotePort":3773,"credential":"test"}');
      const reattach = await prepareHostGithub(row.id, true, "attach").validate();
      expect(JSON.parse(reattach.catalog(saved)).devcontainers[0].github).toBe(false);
      reattach.commit();
      const { grant } = await attach(row.id, "0.1.17", true);
      expect(share).toHaveBeenCalledTimes(2);
      expect(JSON.parse(grant!.catalog(saved)).devcontainers[0].github).toBe(true);
      await grant!.commit()?.();
      expect(share).toHaveBeenCalledTimes(3);
    } finally {
      closeAll();
      vi.useRealTimers();
      docker.mockRestore();
      NodeModule.syncBuiltinESMExports();
    }
  });
  it("uses the last configured remote user and only exact workspace mounts", () => {
    expect(parseContainer(row)).toMatchObject({
      user: "vscode",
      running: false,
      workspace: "/workspaces/app",
      github: false,
    });
    expect(parseContainer({ ...row, folder: "/projects" })).toBeUndefined();
    expect(parseContainer({ ...row, metadata: "bad" })).toBeUndefined();
  });
  it("uses single-object metadata for both discovery and application ports", () => {
    const metadata = JSON.stringify({
      remoteUser: "node",
      forwardPorts: [3000, 4000],
      portsAttributes: { "3000": { requireLocalPort: true }, "4000": { onAutoForward: "ignore" } },
    });
    expect(parseContainer({ ...row, metadata })?.user).toBe("node");
    expect([...configuredPorts(metadata)]).toEqual([[3000, true]]);
    expect(parseContainer({ ...row, metadata: "null" })).toBeUndefined();
  });
  it("merges declared local ports and respects ignored and required ports", () => {
    const metadata = JSON.stringify([
      { forwardPorts: [3000, 4000, 0, 70000, "other:80", "localhost:8080"] },
      {
        forwardPorts: [3000],
        portsAttributes: {
          "4000": { onAutoForward: "ignore" },
          "3000": { requireLocalPort: true },
        },
      },
    ]);
    expect([...configuredPorts(metadata)]).toEqual([
      [3000, true],
      [8080, false],
    ]);
  });
  it("honors numeric ranges and merges exact port policies across metadata entries", () => {
    const metadata = JSON.stringify([
      {
        forwardPorts: [3000, 3001, 3002, 4001],
        portsAttributes: {
          "3000-3002": { onAutoForward: "ignore" },
          "3001": { requireLocalPort: true },
          "4000-4010": { requireLocalPort: true },
        },
      },
      { portsAttributes: { "3001": { onAutoForward: "silent" } } },
    ]);
    expect([...configuredPorts(metadata)]).toEqual([
      [3001, true],
      [4001, true],
    ]);
  });
  it("restores only available matching names and addresses, keeping unavailable choices intact", () => {
    const saved = [
      { name: "logs", pin: "original" },
      { name: "errors", pin: "other" },
    ];
    expect(
      eligibleGrants(saved, [
        { name: "logs", pin: "moved" },
        { name: "renamed", pin: "other" },
      ]),
    ).toEqual([]);
    expect(eligibleGrants(saved, [saved[1]!])).toEqual([saved[1]]);
    expect(eligibleGrants(saved, [])).toEqual([]);
    expect(eligibleGrants(saved, saved)).toHaveLength(2);
  });
  it("never persists renderer-supplied GitHub or MCP grants", () => {
    const raw = JSON.stringify({
      profiles: [{ httpBaseUrl: "http://127.0.0.1:11111" }],
      devcontainers: [
        {
          id: row.id,
          port: 11111,
          remotePort: 3773,
          github: true,
          grants: [{ name: "logs", pin: "test" }],
        },
      ],
    });
    expect(JSON.parse(withRoutes(raw)).devcontainers).toBeUndefined();
  });
});

it("removes saved and unavailable routes only after a successful catalog write", async () => {
  const listener = NodeNet.createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");
  const port = address.port;
  const profiles = [{ httpBaseUrl: "http://127.0.0.1:" + port }];
  const route = {
    id: "af10521c-8d04-4917-9445-5e4f8fb615f4",
    sandbox: "offline",
    port,
    remotePort: 3773,
    grants: [{ name: "logs", pin: "address" }],
    apps: [{ remotePort: 3000, port: 3001 }],
  };
  const saved = JSON.stringify({ profiles, devcontainers: [route] });
  using _boxes = vi.spyOn(Runtime, "sandboxes").mockResolvedValue([]);
  using _servers = vi.spyOn(Runtime, "available").mockResolvedValue([]);
  try {
    for (const occupied of [true, false]) {
      if (!occupied) await new Promise<void>((resolve) => listener.close(() => resolve()));
      await restoreRoutes(saved, "0.1.17", "/unused");
      const removal = withRoutes('{"profiles":[]}');
      finishRouteSave(removal, false);
      expect(JSON.parse(withRoutes(JSON.stringify({ profiles }))).devcontainers).toMatchObject([
        route,
      ]);
      finishRouteSave(withRoutes('{"profiles":[]}'), true);
      expect(hostRoutes()).toEqual([]);
      expect(JSON.parse(withRoutes(saved)).devcontainers).toBeUndefined();
    }
  } finally {
    if (listener.listening) listener.close();
    closeAll();
  }
});

it("keeps offline approvals and port choices through catalog rewrites and persists revocation", async () => {
  const listener = NodeNet.createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");
  const port = address.port;
  const profiles = [{ httpBaseUrl: "http://127.0.0.1:" + port }];
  const id = "af10521c-8d04-4917-9445-5e4f8fb615f4";
  const grants = [{ name: "logs", pin: "address" }];
  const apps = [{ remotePort: 3000, port: 3001 }];
  const saved = JSON.stringify({
    profiles,
    devcontainers: [{ id, sandbox: "offline", port, remotePort: 3773, grants, apps }],
  });
  using _boxes = vi.spyOn(Runtime, "sandboxes").mockResolvedValue([]);
  using _servers = vi.spyOn(Runtime, "available").mockResolvedValue([]);
  try {
    await restoreRoutes(saved, "0.1.17", "/unused");
    expect(JSON.parse(withRoutes(JSON.stringify({ profiles }))).devcontainers[0]).toMatchObject({
      id,
      grants,
      apps,
    });
    expect(hostRoutes()).toContainEqual({ id, host: profiles[0]!.httpBaseUrl });
    using _archive = vi.spyOn(Runtime, "guestArchive").mockResolvedValue("archive");
    using _install = vi.spyOn(Runtime, "install").mockResolvedValue("launch");
    using _exec = vi
      .spyOn(Runtime, "execute")
      .mockResolvedValue('{"remotePort":3773,"credential":"test"}');
    using _probe = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ environmentId: "box" }));
    _boxes.mockResolvedValue([
      { id, sandbox: "offline", running: true, user: "user", workspace: "/repo", folder: "/repo" },
    ]);
    _servers.mockClear();
    for (const success of [false, true]) {
      const { host } = await attach(id, "0.1.17", false, "/unused");
      const catalog = withRoutes(JSON.stringify({ profiles: [{ httpBaseUrl: host }] }));
      expect(JSON.parse(catalog).devcontainers[0]).toMatchObject({ grants, apps });
      expect(_servers).not.toHaveBeenCalled();
      finishRouteSave(catalog, success);
      expect(_servers).toHaveBeenCalledTimes(success ? 1 : 0);
      if (success) expect(JSON.parse(withRoutes(catalog)).devcontainers[0].grants).toEqual(grants);
      expect(hostRoutes()).toContainEqual({ id, host: success ? host : profiles[0]!.httpBaseUrl });
    }
    closeAll();
    _boxes.mockResolvedValue([]);
    await restoreRoutes(saved, "0.1.17", "/unused");
    expect(
      JSON.parse((await prepareHostMcp("/unused", id, []).validate()).catalog(saved))
        .devcontainers[0].grants,
    ).toEqual([]);

    expect(JSON.parse(withRoutes(saved)).devcontainers[0].grants).toEqual([]);
    closeAll();
    const dockerId = "a".repeat(64);
    const occupied = JSON.stringify({
      profiles,
      devcontainers: [{ id: dockerId, port, remotePort: 3773, github: true }],
    });
    await restoreRoutes(occupied, "0.1.17", "/unused");
    const switchMode = prepareHostGithub(dockerId, "other");
    const reduced = switchMode.reduction!(occupied);
    await expect(switchMode.validate()).rejects.toThrow("unavailable");
    closeAll();
    await restoreRoutes(reduced, "0.1.17", "/unused");
    expect(JSON.parse(withRoutes(occupied)).devcontainers[0].github).toBe(false);
    await prepareHostGithub(dockerId, false).validate();
    expect(JSON.parse(withRoutes(occupied)).devcontainers[0].github).toBe(false);
    closeAll();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await restoreRoutes(saved, "0.1.17", "/unused");
    const rewritten = withRoutes(JSON.stringify({ profiles, devcontainers: [{ id, grants: [] }] }));
    expect(JSON.parse(rewritten).devcontainers[0]).toMatchObject({ id, grants, apps });

    using revoke = vi.spyOn(Runtime, "revoke");
    const control = { name: "t3-code", pin: "orchestration-v1:desktop" };
    const elevated = { ...control, access: "full-access" as const };
    _servers.mockResolvedValueOnce([control]);
    const upgrade = await prepareHostMcp("/unused", id, [...grants, elevated]).validate();
    const upgraded = upgrade.catalog(rewritten);
    upgrade.commit();
    closeAll();
    await restoreRoutes(upgraded, "0.1.17", "/unused");
    expect(JSON.parse(withRoutes(upgraded)).devcontainers[0].grants).toEqual([...grants, elevated]);
    revoke.mockClear();
    const downgrade = prepareHostMcp("/unused", id, [...grants, control]);
    expect(revoke).toHaveBeenCalledWith(id);
    const reducedAccess = (await downgrade.validate()).catalog(upgraded);
    closeAll();
    await restoreRoutes(reducedAccess, "0.1.17", "/unused");
    expect(JSON.parse(withRoutes(reducedAccess)).devcontainers[0].grants).toEqual([
      ...grants,
      control,
    ]);
    const replace = prepareHostMcp("/unused", id, [{ name: "logs", pin: "moved" }]);
    const retained = replace.reduction!(rewritten);
    await expect(replace.validate()).rejects.toThrow();
    expect(JSON.parse(retained).devcontainers[0].grants).toBeUndefined();
    const validation = Promise.withResolvers<typeof grants>();
    _servers.mockReturnValueOnce(validation.promise);
    const stale = prepareHostMcp("/unused", id, grants).validate();
    const revokeAll = await prepareHostMcp("/unused", id, []).validate();
    validation.resolve(grants);
    await expect(stale).rejects.toThrow("Host access changed");
    expect(revoke).toHaveBeenCalledWith(id);
    expect(JSON.parse(withRoutes(saved)).devcontainers[0].grants).toBeUndefined();
    const revoked = revokeAll.catalog(rewritten);
    revokeAll.commit();
    expect(JSON.parse(revoked).devcontainers[0].grants).toBeUndefined();
    closeAll();
    await restoreRoutes(revoked, "0.1.17", "/unused");
    expect(JSON.parse(withRoutes(saved)).devcontainers[0].grants).toBeUndefined();
    expect(JSON.parse(withRoutes('{"profiles":[]}')).devcontainers).toBeUndefined();
  } finally {
    if (listener.listening) listener.close();
    closeAll();
  }
});

it("keeps only one provisional listener for racing attaches until the catalog write succeeds", async () => {
  const id = "af10521c-8d04-4917-9445-5e4f8fb615f4";
  using _boxes = vi
    .spyOn(Runtime, "sandboxes")
    .mockResolvedValue([
      { id, sandbox: "box", running: true, user: "user", workspace: "/repo", folder: "/repo" },
    ]);
  using listeners = vi.spyOn(NodeNet.Server.prototype, "listen");
  const active = () =>
    listeners.mock.contexts.filter(
      (server): server is NodeNet.Server => server instanceof NodeNet.Server && server.listening,
    );
  using _install = vi.spyOn(Runtime, "install").mockResolvedValue("launch");
  using _exec = vi
    .spyOn(Runtime, "execute")
    .mockResolvedValue('{"remotePort":3773,"credential":"test"}');
  using _probe = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ environmentId: "box" }));
  try {
    for (const saved of [false, true]) {
      const barrier = Promise.withResolvers<string>();
      let arrivals = 0;
      using _archive = vi.spyOn(Runtime, "guestArchive").mockImplementation(() => {
        if (++arrivals === 2) barrier.resolve("archive");
        return barrier.promise;
      });
      const attempts = await Promise.allSettled([attach(id, "0.1.17"), attach(id, "0.1.17")]);
      const attached = attempts.filter((result) => result.status === "fulfilled");
      expect(attached).toHaveLength(1);
      expect(active()).toHaveLength(1);
      const { host } = attached[0]!.value;
      const catalog = withRoutes(JSON.stringify({ profiles: [{ httpBaseUrl: host }] }));
      expect(hostRoutes()).toEqual([]);
      finishRouteSave(catalog, saved);
      expect(active()).toHaveLength(saved ? 1 : 0);
      expect(hostRoutes()).toEqual(saved ? [{ id, host }] : []);
      if (!saved) expect(JSON.parse(withRoutes(catalog)).devcontainers).toBeUndefined();
    }
  } finally {
    closeAll();
    for (const server of active()) server.close();
  }
});

it.skipIf(NodeProcess.platform !== "linux")(
  "only asks the broker for github.com credentials",
  async () => {
    const home = await NodeFSP.mkdtemp("/tmp/t3-gh-");
    const dir = home + "/.t3/ssh-launch/devcontainer";
    const env = { HOME: home, GH_CONFIG_DIR: home, PATH: home + ":/usr/bin:/bin" };
    const exec = NodeUtil.promisify(NodeChildProcess.execFile);
    const requests = vi.fn();
    const server = NodeNet.createServer((socket) => {
      requests();
      socket.end("fixture\n");
    });
    try {
      await exec("sh", ["-c", Github.prepareGithub], { env });
      await NodeFSP.writeFile(
        home + "/gh",
        '#!/bin/sh\nif [ "$GH_TOKEN" = fixture ]; then echo shared; else echo guest; fi\n',
        { mode: 0o700 },
      );
      await new Promise<void>((resolve, reject) =>
        server.once("error", reject).listen(dir + "/github.sock", resolve),
      );
      const run = async (args: string, extra = {}) =>
        (
          await exec(dir + "/bin/gh", args.split(" "), { cwd: home, env: { ...env, ...extra } })
        ).stdout.trim();
      expect(await run("api user")).toBe("shared");
      expect(await run("auth token --hostname github.com")).toBe("shared");
      for (const args of [
        "api --hostname acme.ghe.com user",
        "auth token --hostname=acme.ghe.com",
        "auth token -h acme.ghe.com",
        "auth token -hacme.ghe.com",
        "auth token --hostname git.example.com",
        "auth token --hostname github.com --user guest",
      ]) {
        expect(await run(args)).toBe("guest");
      }
      await NodeFSP.writeFile(home + "/hosts.yml", "acme.ghe.com:\n    user: guest\n");
      expect(await run("auth token")).toBe("guest");
      await NodeFSP.unlink(home + "/hosts.yml");
      expect(await run("api user", { GH_HOST: "acme.ghe.com" })).toBe("guest");
      expect(await run("pr list -R acme.ghe.com/org/repo")).toBe("guest");
      expect(await run("pr list", { GH_REPO: "acme.ghe.com/org/repo" })).toBe("guest");
      expect(await run("auth token --hostname github.com", { GH_TOKEN: "explicit" })).toBe("guest");
      expect(await run("pr list --repo=git.example.com/org/repo")).toBe("guest");
      await NodeFSP.writeFile(
        home + "/git",
        "#!/bin/sh\necho 'origin git@acme.ghe.com:org/repo.git (fetch)'\n",
        { mode: 0o700 },
      );
      expect(await run("pr list")).toBe("guest");
      expect(requests).toHaveBeenCalledTimes(2);
    } finally {
      server.close();
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  },
);

it.skipIf(NodeProcess.platform !== "linux")(
  "pins restricted gh and git to one owner and fails closed without a broker",
  async () => {
    const home = await NodeFSP.mkdtemp("/tmp/t3-pat-");
    const dir = home + "/.t3/ssh-launch/devcontainer";
    const env = {
      HOME: home,
      PATH: home + ":/usr/bin:/bin",
      T3CODE_GITHUB_OWNER: "example",
      GH_TOKEN: "inherited",
    };
    const exec = NodeUtil.promisify(NodeChildProcess.execFile);
    const run = async (command: string) =>
      (
        await exec(
          "sh",
          [
            "-c",
            Github.prepareGithub + "\nunset T3CODE_GITHUB_OWNER T3CODE_GH_WRAPPER_DIR\n" + command,
          ],
          { env, cwd: home },
        )
      ).stdout.trim();
    const server = NodeNet.createServer((socket) => socket.end("github_pat_fixture\n"));
    try {
      await NodeFSP.writeFile(home + "/gh", '#!/bin/sh\necho "$GH_TOKEN"\n', { mode: 0o700 });
      await run("git init -q && git remote add origin git@github.com:Example/demo.git");
      expect(await Github.githubOwner(home)).toBe("example");
      await expect(run("gh api user")).rejects.toThrow();
      await new Promise<void>((resolve, reject) =>
        server.once("error", reject).listen(dir + "/github-example.sock", resolve),
      );
      expect(await run("gh api user")).toBe("github_pat_fixture");
      await expect(run("gh auth token --user personal")).rejects.toThrow();
      await expect(run("gh api --hostname acme.ghe.com user")).rejects.toThrow();
      expect(await run("git remote get-url origin")).toBe("https://github.com/Example/demo.git");
      // A root guest user sees a bind-mounted checkout as owned by someone else.
      expect(
        await run("GIT_TEST_ASSUME_DIFFERENT_OWNER=1 git config --local remote.origin.url"),
      ).toBe("git@github.com:Example/demo.git");
      expect(
        await run("printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill"),
      ).toContain("password=github_pat_fixture");
      await run("git remote set-url origin https://github.com.evil.test/org/demo");
      expect(await Github.githubOwner(home)).toBeUndefined();
      await expect(Github.restrictedToken("example", home)).rejects.toThrow("origin changed");
    } finally {
      server.close();
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  },
);

it.skipIf(NodeProcess.platform !== "linux")(
  "rejects retained servers using a different GitHub socket in either direction",
  async () => {
    const home = await NodeFSP.mkdtemp("/tmp/t3-mode-");
    const dir = home + "/ssh-launch/devcontainer";
    const exec = NodeUtil.promisify(NodeChildProcess.execFile);
    try {
      await NodeFSP.mkdir(dir, { recursive: true });
      await NodeFSP.writeFile(dir + "/run-t3.sh", '#!/bin/sh\ncat "$T3CODE_HOME/pid"\n', {
        mode: 0o700,
      });
      // /proc retains the startup environment even after the launcher changes its selection.
      const check = (running: string, requested: string, wrapper = "/wrapper") =>
        exec(
          "sh",
          [
            "-c",
            'set -eu; echo $$ > "$T3CODE_HOME/pid"; export T3CODE_GITHUB_OWNER="$1" T3CODE_GH_WRAPPER_DIR=/wrapper\n' +
              Github.verifyGithubMode,
            "test",
            requested,
          ],
          {
            env: {
              PATH: "/wrapper:/usr/bin:/bin",
              T3CODE_GH_WRAPPER_DIR: wrapper,
              T3CODE_HOME: home,
              T3CODE_GITHUB_OWNER: running,
            },
          },
        );
      await check("example", "example");
      await check("", "");
      await expect(check("", "", "")).rejects.toThrow("Stop the existing guest");
      await expect(check("example", "")).rejects.toThrow("Stop the existing guest");
      await expect(check("", "example")).rejects.toThrow("Stop the existing guest");
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  },
);

it("retains a signing pin across catalog updates and revokes it when offline", async () => {
  const listener = NodeNet.createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");
  const { port } = address;
  const id = "f".repeat(64);
  const host = "http://127.0.0.1:" + port;
  const raw = JSON.stringify({
    profiles: [{ httpBaseUrl: host }],
    devcontainers: [{ id, port, remotePort: 3773, signing: "pin", github: "example" }],
  });
  try {
    await restoreRoutes(raw, "0.1.17", "");
    expect(hostRoutes()).toEqual([
      { id, host, signing: "pin", signingActive: false, github: "example" },
    ]);
    expect(JSON.parse(withRoutes(raw)).devcontainers[0].signing).toBe("pin");
    const pending = prepareHostSigning(id, "");
    const change = await pending.validate();
    const saved = change.catalog(raw);
    change.commit();
    closeAll();
    await restoreRoutes(saved, "0.1.17", "");
    expect(hostRoutes()).toEqual([{ id, host, github: "example" }]);
  } finally {
    listener.close();
    closeAll();
  }
});
