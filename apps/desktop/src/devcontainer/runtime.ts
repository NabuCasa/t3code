// oxlint-disable effecttsgo/node-builtin-import -- Desktop owns the two authenticated exec processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";
import * as NodeNet from "node:net";
import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeTimers from "node:timers";
import type { DesktopDevcontainer, DesktopGrant } from "@t3tools/contracts/ipc";
import { buildRemoteLaunchScript, buildRemoteT3RunnerScript } from "@t3tools/ssh/tunnel";

const run = NodeUtil.promisify(NodeChildProcess.execFile);
function sandboxEnv() {
  const env = { ...NodeProcess.env };
  if (env.T3_PILOT_HOST_HOME) {
    env.HOME = env.T3_PILOT_HOST_HOME;
    for (const key of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"])
      delete env[key];
  }
  return env;
}
async function sbx(...args: string[]) {
  return JSON.parse((await run("sbx", args, { env: sandboxEnv(), timeout: 8000 })).stdout);
}
export async function verify(target: DesktopDevcontainer) {
  if (target.sandbox) {
    const row = await sbx("inspect", target.sandbox, "--json");
    if (row.id !== target.id || row.state !== "running" || row.mcp_mode !== "static")
      throw new Error("Sandbox stopped, replaced or using dynamic MCP.");
  } else {
    const row = await run(
      "docker",
      ["inspect", "--type", "container", "--format", "{{.Id}} {{.State.Running}}", target.id],
      { timeout: 8000 },
    );
    if (row.stdout.trim() !== target.id + " true") throw new Error("Container unavailable.");
  }
}
export async function sandboxes(): Promise<DesktopDevcontainer[]> {
  const rows: { id: string; name: string; status: string }[] = await sbx("ls", "--json");
  const result: DesktopDevcontainer[] = [];
  for (const row of rows) {
    if (row.status !== "running" || !/^[a-zA-Z0-9][\w.-]*$/u.test(row.name)) continue;
    const info = await sbx("inspect", row.name, "--json").catch(() => undefined);
    if (info?.id !== row.id || info.state !== "running" || info.mcp_mode !== "static") continue;
    result.push({
      id: row.id,
      sandbox: row.name,
      workspace: info.effective_working_dir,
      folder: "sbx · " + row.name,
      running: true,
      user: "agent",
    });
  }
  return result;
}

export function execTarget(target: DesktopDevcontainer, cmd: string[]) {
  return target.sandbox
    ? {
        command: "sbx",
        args: ["exec", "-i", "--no-progress", target.sandbox, ...cmd],
        env: sandboxEnv(),
      }
    : {
        command: "docker",
        args: ["exec", "-i", "-u", target.user, "-w", target.workspace, target.id, ...cmd],
        env: NodeProcess.env,
      };
}

// Docker can retain the image user's HOME even with exec -u. Keep writable custom homes.
export const remoteHome = String.raw`
if (!$ENV{HOME} || !-d $ENV{HOME} || !-w $ENV{HOME} || !-x $ENV{HOME}) {
  my $home = (getpwuid($>))[7];
  die "No writable home for remote user\n" unless $home && -d $home && -w $home && -x $home;
  $ENV{HOME} = $home;
}
`;

export async function execute(target: DesktopDevcontainer, args: string[], input: string | Buffer) {
  await verify(target);
  const spec = execTarget(
    target,
    target.sandbox
      ? args
      : ["perl", "-e", remoteHome + "exec {$ARGV[0]} @ARGV or die $!", "--", ...args],
  );
  return await new Promise<string>((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      spec.command,
      spec.args,
      { env: spec.env, timeout: 240000, maxBuffer: 4194304 },
      (error, stdout, stderr) => {
        if (error)
          reject(new Error(stderr.trim().split("\n")[0]?.slice(0, 240) || "Guest command failed."));
        else resolve(stdout.trim());
      },
    );
    child.stdin?.on("error", () => {}).end(input);
  });
}

let digest: Promise<string> | undefined;
async function archiveDigest(archive: string) {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(archive)) hash.update(chunk);
  return hash.digest("hex");
}

export async function guestArchive() {
  if (NodeProcess.platform !== "linux" || NodeProcess.arch !== "x64" || !NodeProcess.resourcesPath)
    throw new Error("This guest build requires T3 Desktop for Linux x64.");
  // The main bundle and guest archive are siblings in both app.asar and the loose pilot.
  const archive = NodePath.join(__dirname, "guest.tar.gz");
  const stat = await NodeFS.promises.stat(archive).catch(() => undefined);
  if (!stat?.isFile() || !stat.size)
    throw new Error(
      "This desktop is missing the guest runtime. Build it with scripts/package-guest.sh before attaching.",
    );
  return archive;
}

const guestEnvironment = `export T3CODE_MCP_GUEST=1
${NodeProcess.env.T3CODE_DISABLE_TAILSCALE === "1" ? "export T3CODE_DISABLE_TAILSCALE=1" : ""}`;

// run-t3.sh is already staged for the next build. Until the server switches,
// database commands must use the build that owns the current schema.
export function pairingRunner(deferred: boolean) {
  if (!deferred) return 'runner="$HOME/.t3/ssh-launch/devcontainer/run-t3.sh"';
  return `${guestEnvironment}
pid=$(cat "$HOME/.t3/ssh-launch/devcontainer/pid")
case "$pid" in ''|*[!0-9]*) exit 1;; esac
runner=$(readlink "/proc/$pid/exe")
root=$(cd "$HOME/.t3/runtime/pilot" && pwd -P)
case "$runner" in "$root"/*/t3) ;; *) echo "Cannot locate the running guest build. Retry attachment." >&2; exit 1;; esac`;
}

export async function install(target: DesktopDevcontainer, version: string, forceUpgrade = false) {
  const archive = await guestArchive();
  digest ??= archiveDigest(archive).catch((error) => {
    digest = undefined;
    throw error;
  });
  const hash = await digest;
  const dir = '"$HOME/.t3/runtime/pilot/' + hash + '"';
  const probe = await execute(
    target,
    ["sh", "-c", "test -x " + dir + "/t3 && echo yes || echo no"],
    "",
  );
  if (probe !== "yes")
    await execute(
      target,
      [
        "sh",
        "-c",
        `set -eu
umask 077
dest=${dir}
mkdir -p "$HOME/.t3/runtime/pilot"
tmp=$(mktemp -d "$dest.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
cat >"$tmp/archive"
echo "${hash}  $tmp/archive" | sha256sum -c - >/dev/null
tar xzf "$tmp/archive" -C "$tmp"
rm "$tmp/archive"
"$tmp/t3" --version
mv -T "$tmp" "$dest"`,
      ],
      await NodeFS.promises.readFile(archive),
    );
  const options = {
    archiveVersion: version,
    recheckManagedServer: true,
    deferGuestUpgrade: !target.sandbox && !forceUpgrade,
  };
  const original = buildRemoteT3RunnerScript(options).trimEnd();
  const launch = buildRemoteLaunchScript(options);
  if (!launch.includes(original)) throw new Error("Unknown T3 launcher.");
  return launch.replace(
    original,
    () => `#!/bin/sh
${guestEnvironment}
exec ${dir}/t3 "$@"`,
  );
}

const pipes = new Map<string, { grants: readonly DesktopGrant[]; stop: () => void }>();
export function active(id: string) {
  return pipes.get(id)?.grants ?? [];
}
export function revoke(id: string) {
  pipes.get(id)?.stop();
}
export function revokeAll() {
  for (const pipe of pipes.values()) pipe.stop();
}

function control(stateDir: string, message: object) {
  return new Promise<{ socket: NodeNet.Socket; reply: string }>((resolve, reject) => {
    const socket = NodeNet.connect(NodePath.join(stateDir, "host-mcp.sock"));
    socket.setTimeout(10000, () => socket.destroy());
    socket
      .on("error", () => socket.destroy())
      .once("close", () =>
        reject(new Error("Host MCP sharing unavailable. Refresh and check host sign-ins.")),
      );
    socket.write(JSON.stringify(message) + "\n");
    let data = "";
    function read(chunk: Buffer) {
      const end = chunk.indexOf(10);
      data += end < 0 ? chunk : chunk.subarray(0, end + 1);
      if (data.length > 65536) {
        socket.destroy();
        return;
      }
      if (!data.endsWith("\n")) return;
      socket.pause();
      socket.off("data", read);
      if (end + 1 < chunk.length) socket.unshift(chunk.subarray(end + 1));
      socket.setTimeout(0);
      resolve({ socket, reply: data.trim() });
    }
    socket.on("data", read);
  });
}
export async function available(
  stateDir: string,
  saved?: readonly DesktopGrant[],
): Promise<DesktopGrant[]> {
  const { socket, reply } = await control(stateDir, { list: true, saved });
  socket.destroy();
  return JSON.parse(reply);
}

export async function connected(stderr: NodeJS.ReadableStream) {
  await new Promise<void>((resolve, reject) => {
    const expected = "connected\n";
    let received = "";
    // oxlint-disable-next-line effecttsgo/global-timers -- Bound the entire handshake, including partial reads.
    const timer = NodeTimers.setTimeout(
      () => finish(new Error("Guest handshake timed out.")),
      10000,
    );
    function finish(error?: Error) {
      NodeTimers.clearTimeout(timer);
      stderr.off("data", read).off("end", closed).off("close", closed).off("error", finish);
      if (error) reject(error);
      else resolve();
    }
    function closed() {
      finish(new Error("T3 guest unavailable. Attach the updated guest first."));
    }
    function read(chunk: Buffer) {
      received += chunk.toString();
      if (received.startsWith(expected)) finish();
      else if (!expected.startsWith(received))
        finish(new Error("Guest socket unavailable. Attach the updated guest first."));
    }
    stderr.once("end", closed).once("close", closed).once("error", finish).on("data", read);
  });
}

export async function share(
  stateDir: string,
  target: DesktopDevcontainer,
  grants: readonly DesktopGrant[],
  relay: string,
  signal: AbortSignal,
) {
  await verify(target);
  signal.throwIfAborted();
  const spec = execTarget(target, ["perl", "-e", target.sandbox ? relay : remoteHome + relay]);
  const child = NodeChildProcess.spawn(spec.command, spec.args, { env: spec.env, stdio: "pipe" });
  let socket: NodeNet.Socket | undefined;
  let stopped = false;
  const stop = () => {
    stopped = true;
    if (pipes.get(target.id)?.stop === stop) pipes.delete(target.id);
    socket?.destroy();
    child.kill();
  };
  pipes.set(target.id, { stop, grants: [] });
  child.on("error", stop).once("close", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  child.stderr.on("error", stop);
  try {
    await connected(child.stderr);
    await verify(target);
    const id = NodeCrypto.randomUUID();
    const result = await control(stateDir, { grants, id });
    socket = result.socket;
    if (stopped || signal.aborted || result.reply !== "ok")
      throw new Error("MCP approval expired.");
    socket.once("close", stop);
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
    const ack = await control(stateDir, { waitFor: id });
    ack.socket.destroy();
    if (stopped || signal.aborted || ack.reply !== "ready")
      throw new Error("Guest MCP sharing unavailable.");
    pipes.set(target.id, { stop, grants });
  } catch (error) {
    stop();
    throw error;
  }
}
