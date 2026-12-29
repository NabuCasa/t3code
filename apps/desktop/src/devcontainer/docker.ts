// oxlint-disable effecttsgo/node-builtin-import -- Docker's interactive stdio carries each full-duplex loopback connection.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeProcess from "node:process";
import * as NodePath from "node:path";
import {
  installSigningArgs,
  prepareSigningArgs,
  clearSigning,
  shareSigning,
  signingIdentity,
  signingEnvironment,
} from "./signing.ts";
import * as Runtime from "./runtime.ts";
import { githubOwner, prepareGithub, shareGithub, verifyGithubMode } from "./github.ts";
import * as NodeNet from "node:net";
import { buildRemoteLaunchScript } from "@t3tools/ssh/tunnel";
import { isRuntimeModeAbove } from "@t3tools/contracts/providerPolicy";
import {
  type DesktopDevcontainer,
  type DesktopGithubAccess,
  type DesktopGrant,
} from "@t3tools/contracts/ipc";

function docker(args: string[], script?: string, command = "docker") {
  return new Promise<string>((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      command,
      args,
      {
        timeout: command === "devcontainer" ? 1200000 : script ? 240000 : 15000,
        maxBuffer: 4 * 1024 * 1024,
        ...(command === "devcontainer" && NodeProcess.env.T3_PILOT_HOST_HOME
          ? { env: { ...NodeProcess.env, HOME: NodeProcess.env.T3_PILOT_HOST_HOME } }
          : {}),
      },
      (error, stdout, stderr) => {
        if (error)
          reject(
            new Error(
              error.code === "ENOENT"
                ? command + " CLI not found."
                : command === "devcontainer"
                  ? "Dev Container CLI failed. Check the workspace configuration and Docker logs."
                  : stderr.trim().split("\n")[0]?.slice(0, 300) || "Docker command failed.",
            ),
          );
        else resolve(stdout.trim());
      },
    );
    child.stdin?.on("error", () => {}).end(script);
  });
}

interface Inspection {
  id: string;
  folder: string;
  metadata: string;
  user: string;
  state: string;
  started: string;
  mounts: Array<{ Source: string; Destination: string }>;
}

export function parseContainer(row: Inspection): DesktopDevcontainer | undefined {
  const workspace = row.mounts.find((m) => m.Source === row.folder)?.Destination;
  if (
    !workspace ||
    !row.folder ||
    !/^[a-f0-9]{64}$/u.test(row.id) ||
    !["running", "exited", "created"].includes(row.state)
  )
    return;
  let user = row.user || "root";
  if (row.metadata) {
    try {
      for (const feature of metadataEntries(row.metadata)) {
        if (typeof feature?.remoteUser === "string" && feature.remoteUser)
          user = feature.remoteUser;
      }
    } catch {
      return;
    }
  }
  const f = forwards.get(row.id);
  return {
    github: f?.github ?? unavailable.get(row.id)?.github ?? false,
    ports: f?.apps.map((a) => ({ remote: a.remotePort, local: a.port })) ?? [],
    id: row.id,
    folder: row.folder,
    workspace,
    user,
    running: row.state === "running",
  };
}

async function inspections(): Promise<Inspection[]> {
  const ids = await docker([
    "ps",
    "-aq",
    "--no-trunc",
    "--filter",
    "label=devcontainer.local_folder",
  ]);
  if (!ids) return [];
  // Ask Docker for only the fields needed here. Config.Env can contain credentials.
  const format =
    '{"id":{{json .Id}},"folder":{{json (index .Config.Labels "devcontainer.local_folder")}},"metadata":{{json (index .Config.Labels "devcontainer.metadata")}},"user":{{json .Config.User}},"state":{{json .State.Status}},"started":{{json .State.StartedAt}},"mounts":{{json .Mounts}}}';
  const rows = await docker([
    "inspect",
    "--type",
    "container",
    "--format",
    format,
    ...ids.split(/\s+/u),
  ]);
  return rows
    .split("\n")
    .map((line): Inspection => JSON.parse(line))
    .sort((a, b) => a.folder.localeCompare(b.folder));
}

export async function discover() {
  const boxes = await Runtime.sandboxes().catch(() => []);
  const dockerRows = await inspections().catch((error) => {
    if (!boxes.length) throw error;
    return [];
  });
  return Promise.all(
    [...dockerRows.flatMap((row) => parseContainer(row) ?? []), ...boxes].map(withMcp),
  );
}
async function withMcp(row: DesktopDevcontainer) {
  const owner = row.sandbox ? undefined : await githubOwner(row.folder);
  return {
    ...row,
    ...(owner ? { githubOwner: owner } : {}),
    shared: currentRoute(row.id)?.grants ?? [],
    activeMcp: Runtime.active(row.id),
  };
}

const opening = new Map<string, Promise<DesktopDevcontainer>>();
export async function openFolder(folder: string) {
  const root = await NodeFSP.realpath(folder);
  const pending = opening.get(root);
  if (pending) return pending;
  const result = resolveFolder(root);
  opening.set(root, result);
  try {
    return await result;
  } finally {
    opening.delete(root);
  }
}

async function resolveFolder(root: string) {
  const rows = await inspections();
  const matches = await Promise.all(
    rows.map(async (row) =>
      (await NodeFSP.realpath(row.folder).catch(() => row.folder)) === root ? row : undefined,
    ),
  );
  const hits = matches.filter((row) => row !== undefined);
  if (hits.length > 1)
    throw new Error("Multiple containers match this folder. Select a container by ID.");
  if (hits[0]) {
    const existing = parseContainer(hits[0]);
    if (!existing)
      throw new Error(
        "Existing container has an unsupported mount or state. No container was created.",
      );
    return withMcp(existing);
  }
  const files = await Promise.all(
    [".devcontainer/devcontainer.json", ".devcontainer.json"].map((name) =>
      NodeFSP.stat(NodePath.join(root, name)).catch(() => undefined),
    ),
  );
  if (!files.some((file) => file?.isFile()))
    throw new Error("Choose a checkout containing a devcontainer configuration.");
  await Runtime.guestArchive();
  const output = await docker(["up", "--workspace-folder", root], undefined, "devcontainer");
  const result = JSON.parse(output.split("\n").at(-1) ?? "{}");
  const created = (await discover()).find(
    (row) => row.id === result.containerId && row.folder === root,
  );
  if (!created)
    throw new Error("Container created but its workspace mount could not be identified.");
  return created;
}

interface PortOptions {
  onAutoForward?: string;
  requireLocalPort?: boolean;
}
interface Metadata {
  remoteUser?: string;
  forwardPorts?: (string | number)[];
  portsAttributes?: Record<string, PortOptions>;
  otherPortsAttributes?: PortOptions;
}
function metadataEntries(metadata: string): Metadata[] {
  const value: unknown = JSON.parse(metadata || "[]");
  const entries = Array.isArray(value) ? value : [value];
  if (entries.some((entry) => !entry || typeof entry !== "object" || Array.isArray(entry)))
    throw new Error("Invalid Dev Container metadata.");
  return entries;
}
export function configuredPorts(metadata: string) {
  const entries = metadataEntries(metadata);
  const attrs = new Map<string, PortOptions>();
  for (const entry of entries)
    for (const [key, options] of Object.entries(entry.portsAttributes ?? {}))
      attrs.set(key, { ...attrs.get(key), ...options });
  const defaults = Object.assign({}, ...entries.map((item) => item.otherPortsAttributes));
  const ports = new Map<number, boolean>();
  for (const entry of entries) {
    for (const spec of entry.forwardPorts ?? []) {
      const match = /^(?:(?:localhost|127\.0\.0\.1):)?(\d+)$/u.exec(String(spec));
      const port = Number(match?.[1]);
      const range = [...attrs].find(([key]) => {
        const bounds = /^(\d+)-(\d+)$/u.exec(key);
        return bounds && Number(bounds[1]) <= port && port <= Number(bounds[2]);
      });
      const opt = attrs.get(String(port)) ?? range?.[1] ?? defaults;
      if (validPort(port) && opt.onAutoForward !== "ignore")
        ports.set(port, opt.requireLocalPort === true);
    }
  }
  return ports;
}

// docker exec uses no TTY. Keep both ends on loopback without republishing ports or recreating the container.
const relay = String.raw`use IO::Socket::INET; use IO::Select;
use IO::Socket::UNIX;
my $s=@ARGV ? IO::Socket::INET->new(PeerAddr=>'127.0.0.1',PeerPort=>$ARGV[0],Proto=>'tcp',Timeout=>5) : IO::Socket::UNIX->new(Peer=>"$ENV{HOME}/.t3/userdata/guest-mcp.sock");
die unless $s;
print STDERR "connected\n";
my $sel=IO::Select->new(\*STDIN,$s);
while (1) {
  for my $src ($sel->can_read) {
    my $input=fileno($src)==0;
    my $n=sysread($src,my $buf,65536);
    exit 1 unless defined $n;
    if (!$n) {
      exit 0 unless $input;
      $sel->remove($src); shutdown($s,1); next;
    }
    my $dest=$input ? $s : \*STDOUT;
    for (my $off=0; $off<$n;) {
      my $sent=syswrite($dest,$buf,$n-$off,$off);
      exit 1 unless $sent;
      $off+=$sent;
    }
  }
}`;

const pendingShares = new Map<string, AbortController>();
function revokeShare(id: string) {
  pendingShares.get(id)?.abort();
  pendingShares.delete(id);
  Runtime.revoke(id);
}

// A saved grant belongs to this exact runtime and upstream. Missing sign-ins
// stay pending and never authorize a different URL with the same server name.
export function eligibleGrants(saved: readonly DesktopGrant[], available: readonly DesktopGrant[]) {
  return saved.filter((g) => available.some((a) => a.name === g.name && a.pin === g.pin));
}
function sameGrant(a: DesktopGrant, b: DesktopGrant | undefined) {
  return (
    a.name === b?.name &&
    a.pin === b.pin &&
    (a.access ?? "approval-required") === (b.access ?? "approval-required")
  );
}
function sameGrants(a: readonly DesktopGrant[], b: readonly DesktopGrant[]) {
  return a.length === b.length && a.every((g, i) => sameGrant(g, b[i]));
}

async function reconnectMcp(f: Forward) {
  const id = f.id;
  if (
    !f.saved ||
    !f.grants.length ||
    !f.stateDir ||
    pendingShares.has(id) ||
    forwards.get(id) !== f
  )
    return;
  const controller = new AbortController();
  pendingShares.set(id, controller);
  try {
    const approved = eligibleGrants(f.grants, await Runtime.available(f.stateDir, f.grants));
    controller.signal.throwIfAborted();
    if (sameGrants(approved, Runtime.active(id))) return;
    Runtime.revoke(id);
    if (!approved.length) return;
    const target = (await discover()).find((c) => c.id === id && c.sandbox === f.sandbox);
    if (!target?.running) return;
    await Runtime.share(f.stateDir, target, approved, relay, controller.signal);
  } finally {
    if (pendingShares.get(id) === controller) pendingShares.delete(id);
  }
}

function startMcp(f: Forward) {
  if (f.retry) clearInterval(f.retry);
  delete f.retry;
  if (!f.grants.length) return;
  // oxlint-disable-next-line effecttsgo/global-timers -- Retry only while the desktop owns this route, including after a host backend restart.
  f.retry = setInterval(() => {
    void reconnectMcp(f).catch(() => undefined);
  }, 30000).unref();
}
// Drop live permissions before any fallible keyring access. Additions wait for commit.
function reduceHostMcp(id: string, requested: readonly DesktopGrant[]) {
  const f = forwards.get(id);
  const route = currentRoute(id);
  if (!route?.grants) return;
  // Apply lower ceilings even offline. Keep the old ceiling until an upgrade is saved.
  const retained = route.grants.flatMap((old) => {
    const next = requested.find((g) => g.name === old.name && g.pin === old.pin);
    if (!next) return [];
    return [
      isRuntimeModeAbove(old.access ?? "approval-required", next.access ?? "approval-required")
        ? next
        : old,
    ];
  });
  if (sameGrants(retained, route.grants)) return;
  route.grants = retained;
  if (f?.saved) {
    revokeShare(id);
    startMcp(f);
    void reconnectMcp(f).catch(() => undefined);
  }
}
// A newer intent supersedes pending validation or persistence for just this permission.
const githubChanges = new WeakMap<object, symbol>();
const mcpChanges = new WeakMap<object, symbol>();
function currentRoute(id: string) {
  // A provisional replacement must not hide the saved route from revocation.
  return unavailable.get(id) ?? forwards.get(id);
}
function beginChange(id: string, revisions: WeakMap<object, symbol>) {
  const route = currentRoute(id);
  if (!route || ("saved" in route && !route.saved))
    throw new Error("Save this environment before changing host access.");
  const revision = Symbol();
  revisions.set(route, revision);
  return () => {
    if (currentRoute(id) !== route || revisions.get(route) !== revision)
      throw new Error("Host access changed. Refresh and try again.");
  };
}

export function prepareHostMcp(stateDir: string, id: string, grants: readonly DesktopGrant[]) {
  const check = beginChange(id, mcpChanges);
  reduceHostMcp(id, grants);
  const f = forwards.get(id);
  const existing = currentRoute(id)?.grants ?? [];
  const additions = grants.filter((g) => !existing.some((old) => sameGrant(old, g)));
  return {
    reduction: additions.length
      ? (raw: string) => {
          check();
          return withRoutes(raw, { id, grants: existing });
        }
      : undefined,
    async validate() {
      check();
      if (
        additions.length &&
        (!f?.saved ||
          !sameGrants(additions, eligibleGrants(additions, await Runtime.available(stateDir))))
      )
        throw new Error("Host sign-ins changed. Refresh and try again.");
      check();
      return {
        catalog(raw: string) {
          check();
          return withRoutes(raw, { id, grants });
        },
        commit() {
          check();
          if (!f?.saved || (sameGrants(f.grants, grants) && f.stateDir === stateDir)) return;
          revokeShare(id);
          f.stateDir = stateDir;
          f.grants = grants;
          startMcp(f);
          return () => reconnectMcp(f).catch(() => undefined);
        },
      };
    },
  };
}
interface Route {
  signing?: string;
  grants?: readonly DesktopGrant[];
  pilot?: boolean;
  sandbox?: string;
  id: string;
  port: number;
  remotePort: number;
  github?: DesktopGithubAccess;
  apps?: { remotePort: number; port: number }[];
}
interface Listener {
  port: number;
  server: NodeNet.Server;
  sockets: Set<NodeNet.Socket>;
}
interface Forward extends Listener {
  signing?: string;
  signingRetry?: NodeJS.Timeout;
  stopSigning?: () => void;
  signingPending?: AbortController;
  preparingSigning?: symbol;
  grants: readonly DesktopGrant[];
  stateDir: string;
  preferred: NonNullable<Route["apps"]>;
  retry?: NodeJS.Timeout;
  activeGithub?: DesktopGithubAccess;
  githubRetry?: NodeJS.Timeout;
  githubSetup?: Promise<void>;
  pilot: boolean;
  sandbox?: string;
  id: string;
  remotePort: number;
  github: DesktopGithubAccess;
  saved: boolean;
  version: string;
  started: string;
  apps: (Listener & { remotePort: number })[];
  summary: string;
  stopGithub?: (() => void) | undefined;
  waking?: Promise<boolean> | undefined;
  upgradeRetry?: NodeJS.Timeout;
  checking?: Promise<void> | undefined;
}
const forwards = new Map<string, Forward>();
function stop(listener: Listener) {
  listener.server.close();
  for (const socket of listener.sockets) socket.destroy();
}
function close(f: Forward) {
  if (f.upgradeRetry) clearTimeout(f.upgradeRetry);
  if (forwards.get(f.id) === f) forwards.delete(f.id);
  if (f.retry) clearInterval(f.retry);
  if (f.githubRetry) clearTimeout(f.githubRetry);
  revokeShare(f.id);
  stopSigning(f);
  f.stopGithub?.();
  for (const app of f.apps) stop(app);
  stop(f);
}
export function closeAll() {
  unavailable.clear();
  for (const id of pendingShares.keys()) revokeShare(id);
  Runtime.revokeAll();
  for (const f of forwards.values()) close(f);
}
function validPort(port: number) {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}
async function listener(
  id: string,
  port: number,
  remotePort: () => number,
  beforeConnect?: () => Promise<void>,
  sandbox?: string,
): Promise<Listener> {
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy()).once("close", () => sockets.delete(socket));
    void connect(socket).catch(() => socket.destroy());
  });
  async function connect(socket: NodeNet.Socket) {
    if (beforeConnect) await beforeConnect();
    if (socket.destroyed) return;
    const target = {
      id,
      user: "65534:65534",
      workspace: "/",
      running: true,
      folder: "",
      ...(sandbox ? { sandbox } : {}),
    };
    const spec = Runtime.execTarget(target, ["perl", "-e", relay, String(remotePort())]);
    const child = NodeChildProcess.spawn(spec.command, spec.args, {
      env: spec.env,
      stdio: "pipe",
    });
    const destroy = () => socket.destroy();
    socket.on("error", destroy).once("close", () => {
      sockets.delete(socket);
      child.kill();
    });
    child.on("error", destroy).once("close", destroy);
    child.stdin.on("error", destroy);
    child.stdout.on("error", destroy);
    child.stderr.on("error", destroy);
    if (beforeConnect) {
      try {
        await Runtime.connected(child.stderr);
        if (sandbox) await Runtime.verify(target);
      } catch (error) {
        const route = forwards.get(id);
        if (route) route.started = "";
        throw error;
      }
    } else child.stderr.resume();
    if (socket.destroyed) {
      child.kill();
      return;
    }
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  }
  server.maxConnections = 64;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Cannot open the devcontainer port.");
  server.on("error", () => server.close()).unref();
  return { port: address.port, server, sockets };
}

async function listen(route: Route, version: string, stateDir = "") {
  const previous = forwards.get(route.id);
  if (previous) return previous;
  const main = await listener(
    route.id,
    route.port,
    () => f.remotePort,
    () => ensureRunning(f),
    route.sandbox,
  );
  // Another request may have claimed this runtime while the port was binding.
  const winner = forwards.get(route.id);
  if (winner) {
    stop(main);
    if (route.port !== 0) return winner;
    throw new Error("Another attach is already in progress. Refresh and try again.");
  }
  const f: Forward = {
    ...main,
    stateDir,
    grants: route.grants ?? [],
    preferred: route.apps ?? [],
    pilot: route.pilot === true,
    ...(route.sandbox ? { sandbox: route.sandbox } : {}),
    id: route.id,
    remotePort: route.remotePort,
    github: route.github ?? false,
    ...(route.signing && !route.sandbox ? { signing: route.signing } : {}),
    version,
    saved: route.port !== 0,
    started: "",
    apps: [],
    summary: "",
  };
  forwards.set(f.id, f);
  if (!f.saved) {
    // oxlint-disable-next-line effecttsgo/global-timers -- An abandoned pairing must not keep Electron alive.
    setTimeout(() => {
      if (!f.saved && forwards.get(f.id) === f) close(f);
    }, 300000).unref();
  }
  return f;
}

async function forwardApps(f: Forward, row: Inspection, preferred: Route["apps"]) {
  const messages: string[] = [];
  const desired = configuredPorts(row.metadata);
  for (const app of f.apps)
    if (
      !desired.has(app.remotePort) ||
      app.remotePort === f.remotePort ||
      (desired.get(app.remotePort) && app.port !== app.remotePort)
    )
      stop(app);
  f.apps = f.apps.filter((app) => app.server.listening);
  for (const [remote, required] of desired) {
    if (remote === f.remotePort) continue;
    let app = f.apps.find((a) => a.remotePort === remote);
    if (!app) {
      const preferredPort = preferred?.find((a) => a.remotePort === remote)?.port;
      const local = !required && preferredPort && validPort(preferredPort) ? preferredPort : remote;
      const bind = (port: number) => listener(row.id, port, () => remote);
      const bound = await bind(local).catch(() =>
        required ? undefined : bind(0).catch(() => undefined),
      );
      if (!bound) {
        messages.push(remote + " unavailable");
        continue;
      }
      if (forwards.get(row.id) !== f) {
        stop(bound);
        return;
      }
      app = { ...bound, remotePort: remote };
      f.apps.push(app);
    }
    messages.push(remote + " → 127.0.0.1:" + app.port);
  }
  f.preferred = [...desired.keys()].flatMap((remotePort) => {
    // A temporary collision should not replace the saved local port on the next catalog write.
    const saved = preferred?.find((a) => a.remotePort === remotePort && validPort(a.port));
    const current =
      saved && !desired.get(remotePort) ? saved : f.apps.find((a) => a.remotePort === remotePort);
    return current ? [{ remotePort, port: current.port }] : [];
  });
  f.summary = messages.join(" · ");
}

interface Catalog {
  profiles?: { httpBaseUrl?: string }[];
  devcontainers?: Route[];
}
function hasProfile(catalog: Catalog, port: number) {
  return catalog.profiles?.some(
    (p) => p.httpBaseUrl?.replace(/\/$/u, "") === "http://127.0.0.1:" + port,
  );
}
// Only the desktop can create or update approvals. Discard renderer metadata.
const unavailable = new Map<string, Route>();
// Keep the pairing timeout armed until the encrypted catalog write succeeds.
export function finishRouteSave(raw: string, saved: boolean) {
  const catalog: Catalog = JSON.parse(raw);
  for (const route of catalog.devcontainers ?? []) {
    const f = forwards.get(route.id);
    if (!f || f.saved || f.port !== route.port) continue;
    if (!saved) {
      close(f);
      continue;
    }
    f.saved = true;
    // A slow pairing can outlast the first retry, which skips unsaved routes.
    if (f.upgradeRetry) scheduleUpgrade(f);
    f.grants = unavailable.get(f.id)?.grants ?? f.grants;
    const signing = unavailable.get(f.id)?.signing;
    if (signing && !f.sandbox) {
      f.signing = signing;
      resumeSigning(f);
    }
    unavailable.delete(f.id);
    if (f.grants.length) {
      startMcp(f);
      void reconnectMcp(f).catch(() => undefined);
    }
  }
  // A failed removal leaves the previous catalog authoritative, including offline routes.
  if (saved) {
    for (const f of forwards.values())
      if (f.saved && !hasProfile(catalog, f.port)) {
        close(f);
        if (f.signing) void removeSigning(f.id).catch(() => undefined);
      }
    for (const route of unavailable.values())
      if (!hasProfile(catalog, route.port)) {
        unavailable.delete(route.id);
        if (route.signing) void removeSigning(route.id).catch(() => undefined);
      }
  }
}
export function withRoutes(
  raw: string,
  change?: {
    id: string;
    grants?: readonly DesktopGrant[];
    github?: DesktopGithubAccess;
    signing?: string;
  },
) {
  const catalog: Catalog = JSON.parse(raw);
  const routes: Route[] = [];
  let changed = false;
  for (const route of unavailable.values()) {
    // Keep the original approvals until a replacement port is durably paired.
    const replacement = forwards.get(route.id);
    if (replacement && !replacement.saved && hasProfile(catalog, replacement.port)) continue;
    if (hasProfile(catalog, route.port) && !replacement?.saved) {
      if (change?.id === route.id) {
        changed = true;
        routes.push({ ...route, ...change });
      } else routes.push(route);
    }
  }
  for (const f of forwards.values()) {
    const { id, port, remotePort, github } = f;
    if (hasProfile(catalog, port)) {
      const existing = currentRoute(id)?.grants ?? [];
      const signing = (change?.id === id ? change.signing : undefined) ?? currentRoute(id)?.signing;
      const grants = change?.id === id ? (change.grants ?? existing) : existing;
      if (change?.id === id) changed = true;
      routes.push({
        id,
        port,
        remotePort,
        github: change?.id === id ? (change.github ?? github) : github,
        ...(signing ? { signing } : {}),
        pilot: f.pilot,
        ...(f.sandbox ? { sandbox: f.sandbox } : {}),
        apps: f.preferred,
        ...(grants.length ? { grants } : {}),
      });
    }
  }
  if (change && !changed) throw new Error("No matching saved environment.");
  delete catalog.devcontainers;
  if (routes.length) catalog.devcontainers = routes;
  return JSON.stringify(catalog);
}

export async function restoreRoutes(raw: string, version: string, stateDir: string) {
  const catalog: Catalog = JSON.parse(raw);
  for (const route of catalog.devcontainers ?? []) {
    if (
      !(route.sandbox
        ? /^[a-f0-9-]{36}$/u.test(route.id) && /^[a-zA-Z0-9][\w.-]*$/u.test(route.sandbox)
        : /^[a-f0-9]{64}$/u.test(route.id)) ||
      !validPort(route.remotePort) ||
      !validPort(route.port) ||
      !hasProfile(catalog, route.port)
    )
      continue;
    const f = await listen(route, version, stateDir).catch(() => undefined);
    if (!f) {
      unavailable.set(route.id, route);
      continue;
    }
    if (!f.saved) continue;
    unavailable.delete(route.id);
    if (!f.retry) startMcp(f);
    void ensureRunning(f).catch(() => undefined);
  }
}

// Only foreground thread actions may start a stopped container. Passive
// catalog reads, probes and WebSocket retries all use ensureRunning directly.
export function wakeDevcontainer(hosts: readonly string[]): Promise<boolean> {
  const matches = [...forwards.values()].filter(
    (f) => f.saved && !f.sandbox && hosts.includes("http://127.0.0.1:" + f.port),
  );
  const f = matches[0];
  if (matches.length !== 1 || !f) return Promise.resolve(false);
  f.waking ??= wakeSaved(f).finally(() => {
    f.waking = undefined;
  });
  return f.waking;
}

async function wakeSaved(f: Forward) {
  const row = (await inspections()).find((r) => r.id === f.id);
  if (!row || !parseContainer(row) || forwards.get(f.id) !== f) return false;
  if (row.state !== "running") {
    await docker(["start", f.id]);
    f.started = "";
  }
  // A background probe may still be finishing with the pre-start state.
  if (f.checking) await f.checking.catch(() => undefined);
  if (forwards.get(f.id) !== f) return false;
  await ensureRunning(f);
  return true;
}

// T3 reconnects after losing its WebSocket. Check the Docker start timestamp on a new
// connection, coalescing simultaneous requests. A stopped container stays stopped.
function ensureRunning(f: Forward, requested?: DesktopGithubAccess) {
  if (!f.checking)
    f.checking = recover(f, requested).finally(() => {
      f.checking = undefined;
    });
  return f.checking;
}
export async function upgradeDevcontainer(id: string, force = true): Promise<boolean> {
  const f = forwards.get(id);
  if (!f?.saved || f.sandbox || !f.upgradeRetry) return false;
  if (f.checking) {
    await f.checking.catch(() => undefined);
    if (forwards.get(id) !== f) return false;
    if (!f.upgradeRetry) return true;
    return upgradeDevcontainer(id, force);
  }
  f.checking = recover(f, undefined, force ? "force" : "idle").finally(() => {
    f.checking = undefined;
    if (f.upgradeRetry && forwards.get(id) === f) scheduleUpgrade(f);
  });
  await f.checking;
  return !force || !f.upgradeRetry;
}
function scheduleUpgrade(f: Forward) {
  if (f.upgradeRetry) clearTimeout(f.upgradeRetry);
  // oxlint-disable-next-line effecttsgo/global-timers -- Recheck only guests with a pending update.
  f.upgradeRetry = setTimeout(
    () => void upgradeDevcontainer(f.id, false).catch(() => undefined),
    60_000,
  );
  f.upgradeRetry.unref();
}
async function recover(f: Forward, requested?: DesktopGithubAccess, upgrade?: "force" | "idle") {
  if (f.sandbox) {
    const target = (await Runtime.sandboxes()).find(
      (c) => c.id === f.id && c.sandbox === f.sandbox,
    );
    if (!target || forwards.get(f.id) !== f) throw new Error("Sandbox unavailable.");
    if (!f.started) {
      await launch(f, target);
      f.started = "running";
    }
    return;
  }
  if (f.started && !upgrade) {
    const stamp = await docker([
      "inspect",
      "--format",
      "{{.State.Running}} {{.State.StartedAt}}",
      f.id,
    ]);
    if (stamp === "true " + f.started) return;
    if (!stamp.startsWith("true ")) throw new Error("Container stopped.");
  }
  const row = (await inspections()).find((r) => r.id === f.id);
  const target = row && parseContainer(row);
  if (!row || !target?.running || forwards.get(f.id) !== f)
    throw new Error("Devcontainer unavailable.");
  await docker([
    "exec",
    "-u",
    "65534:65534",
    "-w",
    "/",
    f.id,
    "perl",
    "-MIO::Socket::INET",
    "-MIO::Select",
    "-e",
    "1",
  ]);
  await launch(f, target, requested, upgrade === "force");
  if (upgrade && f.upgradeRetry && f.started === row.started) return;
  await forwardApps(f, row, f.preferred);
  if (f.saved) {
    if (f.signing) resumeSigning(f);
    try {
      await setupGithub(f, target);
    } catch {
      // A missing host login must not prevent T3 or MCP from reconnecting.
      retryGithub(f, target);
    }
  } else await setupGithub(f, target);
  f.started = row.started;
}
async function launch(
  f: Forward,
  target: DesktopDevcontainer,
  access = f.github,
  forceUpgrade = false,
) {
  const script = f.pilot
    ? await Runtime.install(target, f.version, forceUpgrade)
    : buildRemoteLaunchScript({ archiveVersion: f.version });
  const owner = typeof access === "string" ? access : undefined;
  if (owner && !/^[a-z0-9][a-z0-9-]{0,38}$/u.test(owner)) throw new Error("Invalid GitHub owner.");
  const execute = () =>
    Runtime.execute(
      target,
      // Pass the checkout name as data, even when its path contains shell syntax.
      [
        "sh",
        "-s",
        "--",
        "devcontainer",
        ...(target.sandbox ? [] : [NodePath.basename(target.folder) + " · Devcontainer"]),
      ],
      (target.sandbox
        ? ""
        : 'export T3CODE_ENVIRONMENT_LABEL="${T3CODE_ENVIRONMENT_LABEL:-$2}"\nset -- "$1"\n' +
          (owner ? "export T3CODE_GITHUB_OWNER=" + owner + "\n" : "unset T3CODE_GITHUB_OWNER\n") +
          prepareGithub +
          signingEnvironment(!!currentRoute(f.id)?.signing || !!f.preparingSigning)) +
        'export T3CODE_HOME="$HOME/.t3"\n' +
        (access ? "(\n" + script + "\n)\n" + verifyGithubMode : script),
    );
  const output = target.sandbox ? await execute() : await writeSigning(f.id, execute);
  const { remotePort, remoteHost, upgradePending } = JSON.parse(output.split("\n").at(-1) ?? "{}");
  if (!validPort(remotePort) || (remoteHost && remoteHost !== "127.0.0.1"))
    throw new Error("Expected an IPv4 loopback server in the devcontainer.");
  if (f.upgradeRetry) clearTimeout(f.upgradeRetry);
  delete f.upgradeRetry;
  if (upgradePending === true && !target.sandbox && forwards.get(f.id) === f) scheduleUpgrade(f);
  f.activeGithub = access;
  f.remotePort = remotePort;
  void reconnectMcp(f).catch(() => undefined);
}
function retryGithub(f: Forward, target: DesktopDevcontainer) {
  if (!f.github || forwards.get(f.id) !== f || f.githubRetry) return;
  // oxlint-disable-next-line effecttsgo/global-timers -- Retry the credential broker independently of backend and port recovery.
  f.githubRetry = setTimeout(() => {
    delete f.githubRetry;
    if (f.github && forwards.get(f.id) === f && !f.stopGithub)
      void setupGithub(f, target).catch(() => retryGithub(f, target));
  }, 30000).unref();
}
// Backend recovery and a scheduled retry must not create competing brokers.
function setupGithub(f: Forward, target: DesktopDevcontainer) {
  return (f.githubSetup ??= startGithub(f, target).finally(() => {
    delete f.githubSetup;
  }));
}
async function startGithub(f: Forward, target: DesktopDevcontainer) {
  if (f.githubRetry) clearTimeout(f.githubRetry);
  delete f.githubRetry;
  f.stopGithub?.();
  f.stopGithub = undefined;
  if (f.github && forwards.get(f.id) === f) {
    const access = f.github;
    if (access !== f.activeGithub)
      throw new Error("Guest GitHub mode changed. Reconnect the devcontainer.");
    const dispose: () => void = await shareGithub(
      f.id,
      target.user,
      () => {
        if (f.stopGithub === dispose) {
          f.stopGithub = undefined;
          retryGithub(f, target);
        }
      },
      typeof access === "string" ? { owner: access, folder: target.folder } : undefined,
      () => forwards.get(f.id) === f && f.github === access && f.stopGithub === dispose,
    );
    if (f.github !== access || forwards.get(f.id) !== f) {
      dispose();
      return;
    }
    f.stopGithub = dispose;
  }
}

// Resolve environment addresses in the main process. Labels and checkout paths are mutable.
export function hostRoutes() {
  return [...Array.from(forwards.values()).filter((f) => f.saved), ...unavailable.values()].map(
    (f) => ({
      id: f.id,
      host: "http://127.0.0.1:" + f.port,
      ...("upgradeRetry" in f && f.upgradeRetry ? { upgradePending: true } : {}),
      ...(f.github ? { github: f.github } : {}),
      ...(f.signing
        ? { signing: f.signing, signingActive: "stopSigning" in f && !!f.stopSigning }
        : {}),
    }),
  );
}
export function isSavedDevcontainer(id: string) {
  const route = currentRoute(id);
  return !!route && !route.sandbox && (!("saved" in route) || route.saved);
}

const signingChanges = new WeakMap<object, symbol>();
function stopSigning(f: Forward) {
  const pending = f.signingPending;
  delete f.signingPending;
  pending?.abort();
  if (f.signingRetry) clearTimeout(f.signingRetry);
  delete f.signingRetry;
  f.stopSigning?.();
  delete f.stopSigning;
}

// Serialize guest file changes so an old handshake cannot reinstall revoked
// defaults, and a delayed cleanup cannot remove a new approval.
const signingWrites = new Map<string, Promise<unknown>>();
async function writeSigning<T>(id: string, write: () => Promise<T>) {
  const pending = (signingWrites.get(id) ?? Promise.resolve()).catch(() => undefined).then(write);
  signingWrites.set(id, pending);
  try {
    return await pending;
  } finally {
    if (signingWrites.get(id) === pending) signingWrites.delete(id);
  }
}

function removeSigning(id: string) {
  return writeSigning(id, async () => {
    const row = (await inspections()).find((r) => r.id === id);
    const target = row && parseContainer(row);
    // Offline containers are cleaned by signingEnvironment on the next launch.
    if (
      target?.running &&
      !target.sandbox &&
      !currentRoute(id)?.signing &&
      !forwards.get(id)?.preparingSigning
    )
      await Runtime.execute(target, ["sh", "-ec", clearSigning], "");
  });
}

async function connectSigning(f: Forward) {
  const pin = f.signing;
  if (!pin || f.sandbox || !f.saved || f.stopSigning || f.signingPending) return;
  const pending = new AbortController();
  f.signingPending = pending;
  const valid = () => forwards.get(f.id) === f && f.signingPending === pending && f.signing === pin;
  try {
    const identity = await signingIdentity();
    if (identity.pin !== pin)
      throw new Error("Desktop signing identity changed. Revoke and approve again.");
    const row = (await inspections()).find((r) => r.id === f.id);
    const target = row && parseContainer(row);
    if (!target?.running || !valid()) throw new Error("Devcontainer unavailable.");
    await writeSigning(f.id, async () => {
      if (!valid()) return;
      // Keep the write queued through guest completion even if approval is revoked.
      await Runtime.execute(target, installSigningArgs(identity), "");
      if (!valid()) return;
      const stop = await shareSigning(f.id, target.user, identity, pending.signal, () => {
        if (valid()) {
          delete f.stopSigning;
          delete f.signingPending;
          retrySigning(f);
        }
      });
      if (!valid()) stop();
      else f.stopSigning = stop;
    });
  } finally {
    if (valid() && !f.stopSigning) delete f.signingPending;
  }
}
function retrySigning(f: Forward) {
  if (!f.signing || f.signingRetry || forwards.get(f.id) !== f) return;
  // oxlint-disable-next-line effecttsgo/global-timers -- The desktop agent may still be locked at login.
  f.signingRetry = setTimeout(() => {
    delete f.signingRetry;
    resumeSigning(f);
  }, 30000).unref();
}
function resumeSigning(f: Forward) {
  void connectSigning(f).catch(() => retrySigning(f));
}

export function prepareHostSigning(id: string, pin: string) {
  const check = beginChange(id, signingChanges);
  const route = currentRoute(id);
  if (!route || route.sandbox) throw new Error("Devcontainer unavailable.");
  const f = forwards.get(id);
  if (!pin) {
    delete route.signing;
    if (f) {
      delete f.signing;
      delete f.preparingSigning;
      stopSigning(f);
    }
  }
  return {
    async validate() {
      const preparation = Symbol();
      const rollback = async () => {
        if (f?.preparingSigning !== preparation) return;
        delete f.preparingSigning;
        await removeSigning(id);
      };
      if (pin) {
        if (!f?.saved || route.signing || (await signingIdentity()).pin !== pin)
          throw new Error("Check the desktop identity and saved devcontainer.");
        const row = (await inspections()).find((r) => r.id === id);
        const target = row && parseContainer(row);
        if (!target?.running || target.sandbox) throw new Error("Devcontainer unavailable.");
        try {
          await writeSigning(id, async () => {
            check();
            f.preparingSigning = preparation;
            await Runtime.execute(target, prepareSigningArgs, "");
          });
          check();
        } catch (error) {
          await rollback();
          throw error;
        }
      }
      check();
      return {
        rollback,
        catalog(raw: string) {
          check();
          return withRoutes(raw, { id, signing: pin });
        },
        commit() {
          check();
          if (!pin) return () => removeSigning(id);
          if (!f) return undefined;
          delete f.preparingSigning;
          f.signing = pin;
          return async () => {
            try {
              await connectSigning(f);
            } catch (error) {
              retrySigning(f);
              throw error;
            }
          };
        },
      };
    },
  };
}

export function prepareHostGithub(
  id: string,
  enabled: DesktopGithubAccess,
  source: "settings" | "attach" | "paired" = "settings",
) {
  const check = beginChange(id, githubChanges);
  const f = forwards.get(id);
  const route = currentRoute(id);
  if (!route || route.sandbox) throw new Error("Devcontainer unavailable.");
  // Persist a revocation before attempting reattachment. A new grant must wait
  // until the backend passes its probe and returns a pairing credential.
  if (source === "attach" && enabled !== route.github) enabled = false;
  if (route.github !== enabled || !enabled) {
    route.github = false;
    f?.stopGithub?.();
    if (f) {
      f.github = false;
      f.stopGithub = undefined;
    }
  }
  // Attach starts stopped containers and sets up the broker during recovery.
  const startNow = enabled && source !== "attach";
  return {
    reduction:
      source === "settings" && enabled && !route.github
        ? (raw: string) => {
            check();
            return withRoutes(raw, { id, github: false });
          }
        : undefined,
    async validate() {
      check();
      if (enabled && !f?.saved && source === "settings")
        throw new Error("Devcontainer unavailable.");
      const row =
        startNow || typeof enabled === "string"
          ? (await inspections()).find((r) => r.id === id)
          : undefined;
      const target = row && parseContainer(row);
      if (typeof enabled === "string") {
        if (!target) throw new Error("Devcontainer unavailable.");
        if ((await githubOwner(target.folder)) !== enabled)
          throw new Error("GitHub origin changed. Refresh and try again.");
      }
      check();
      if (startNow && !target?.running) throw new Error("Devcontainer unavailable.");
      return {
        catalog(raw: string) {
          check();
          return withRoutes(raw, { id, github: enabled });
        },
        commit() {
          check();
          route.github = enabled;
          if (!f || !target || !startNow) return;
          f.github = enabled;
          return async () => {
            if (f.checking) await f.checking.catch(() => undefined);
            check();
            if (f.activeGithub !== enabled) {
              f.started = "";
              await ensureRunning(f);
              check();
            }
            if (f.githubSetup) await f.githubSetup.catch(() => undefined);
            check();
            if (f.stopGithub) return;
            try {
              await setupGithub(f, target);
            } catch {
              retryGithub(f, target);
              throw new Error("GitHub access saved. Check the selected credential. T3 will retry.");
            }
          };
        },
      };
    },
  };
}
export async function attach(
  id: string,
  archiveVersion: string,
  github: DesktopGithubAccess = false,
  stateDir = "",
) {
  const initial = currentRoute(id);
  const revision = initial && githubChanges.get(initial);
  const checkAccess = () => {
    if (initial && githubChanges.get(initial) !== revision)
      throw new Error("GitHub access changed. Refresh and try again.");
  };
  const target = (await discover()).find((c) => c.id === id);
  if (!target) throw new Error("Devcontainer no longer available. Refresh the list.");
  await Runtime.guestArchive();
  if (!target.running) await docker(["start", id]);
  checkAccess();
  if (currentRoute(id) !== initial) throw new Error("Environment changed. Refresh and try again.");
  if (target.sandbox) github = false;
  if (typeof github === "string" && github !== target.githubOwner)
    throw new Error("GitHub origin changed. Refresh and try again.");
  const forward = await listen(
    {
      id,
      pilot: true,
      ...(target.sandbox ? { sandbox: target.sandbox } : {}),
      apps: unavailable.get(id)?.apps ?? [],
      remotePort: 0,
      port: 0,
      github: false,
    },
    archiveVersion,
    stateDir,
  );
  if (forward.checking) await forward.checking.catch(() => undefined);
  checkAccess();
  if (forwards.get(id) !== forward) throw new Error("Devcontainer unavailable.");
  // An explicit attach also repairs a backend that exited inside a running container.
  forward.pilot = true;
  forward.started = "";
  const pendingGrant = github && isSavedDevcontainer(id) && initial?.github !== github;
  if (!pendingGrant && forward.github !== github) {
    if (forward.saved) throw new Error("GitHub access changed. Refresh and try again.");
    forward.stopGithub?.();
    forward.stopGithub = undefined;
    forward.github = github;
    forward.started = "";
  }
  const host = "http://127.0.0.1:" + forward.port;
  try {
    await ensureRunning(forward, github);
    // oxlint-disable-next-line effecttsgo/global-fetch -- Probe the exact loopback listener without proxy redirects before issuing a credential.
    const response = await fetch(host + "/.well-known/t3/environment", {
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
    if (!response.ok || !(await response.json()).environmentId)
      throw new Error("The devcontainer server did not respond.");
    const result = await Runtime.execute(
      target,
      ["sh", "-s", "--"],
      `set -eu
export T3CODE_HOME="$HOME/.t3"
${Runtime.pairingRunner(!!forward.upgradeRetry)}
if ! message=$("$runner" project add "$PWD" 2>&1); then
  case "$message" in
    *ProjectAlreadyExistsError*|*"An active project already exists for '"*) ;;
    *) echo "Could not add the container workspace." >&2; exit 1;;
  esac
fi
"$runner" auth pairing create --ttl 2m --label "T3 Desktop devcontainer" --json
`,
    );
    const { credential } = JSON.parse(result);
    if (typeof credential !== "string" || !credential) throw new Error("No pairing code returned.");
    checkAccess();
    if (forwards.get(id) !== forward) throw new Error("Devcontainer unavailable.");
    const grant = pendingGrant
      ? await prepareHostGithub(id, github, "paired").validate()
      : undefined;
    return { host, pairingCode: credential, portSummary: forward.summary, grant };
  } catch (error) {
    if (!forward.saved) close(forward);
    throw error;
  }
}
