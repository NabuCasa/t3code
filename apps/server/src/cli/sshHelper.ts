// oxlint-disable effecttsgo/node-builtin-import -- port probes are Promise helpers over raw node:net sockets and a node:http request
// oxlint-disable effecttsgo/global-timers -- wait-ready polls in a plain async loop that sleeps between probes
// oxlint-disable effecttsgo/global-date-in-effect -- the wait-ready deadline is tracked inside a plain async loop wrapped in Effect.promise
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";

import packageJson from "../../package.json" with { type: "json" };
import { compareExactServiceVersions, isExactServiceVersion } from "../cloud/serviceProtocol.ts";
import * as DesktopUpdateMarker from "../desktopUpdate/DesktopUpdateMarker.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ownerElsewhere } from "../serverOwnerMachine.ts";
import { serviceLauncherIsServing, stateDirOwned } from "../serviceLauncher.ts";

const canBind = (port: number) =>
  new Promise<boolean>((resolve) => {
    const server = NodeNet.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close((error) => resolve(!error));
    });
  });

// macOS permits this bind over a wildcard listener, so also check loopback connectivity.
const answersOnLoopback = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = NodeNet.connect({ port, host: "127.0.0.1" });
    socket.setTimeout(1000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const pickPort = Command.make("pick-port", {
  portFile: Argument.String("port-file"),
  defaultPort: Argument.Int("default-port"),
  scanWindow: Argument.Int("scan-window"),
}).pipe(
  Command.withHandler(({ portFile, defaultPort, scanWindow }) =>
    Effect.promise(async () => {
      const raw = NodeFS.existsSync(portFile) ? NodeFS.readFileSync(portFile, "utf8").trim() : "";
      const preferred = Number.parseInt(raw, 10);
      const start = Number.isInteger(preferred) ? preferred : defaultPort;
      for (let port = start; port < start + scanWindow; port += 1) {
        if ((await canBind(port)) && !(await answersOnLoopback(port))) {
          process.stdout.write(String(port));
          return;
        }
      }
      process.exitCode = 1;
    }),
  ),
);

export const probe = (port: number, probeTimeoutMs: number, host = "127.0.0.1") =>
  new Promise<"ready" | "refused" | "not-ready">((resolve) => {
    const request = NodeHttp.get(
      { hostname: host, port, path: "/", timeout: probeTimeoutMs },
      (response) => {
        response.resume();
        response.once("end", () => {
          const status = response.statusCode ?? 0;
          resolve(status >= 200 && status < 300 ? "ready" : "not-ready");
        });
        response.once("close", () => resolve("not-ready"));
      },
    );
    request.once("timeout", () => {
      request.destroy();
      resolve("not-ready");
    });
    request.once("error", (error: NodeJS.ErrnoException) =>
      resolve(error.code === "ECONNREFUSED" ? "refused" : "not-ready"),
    );
  });

const waitReady = Command.make("wait-ready", {
  port: Argument.Int("port"),
  timeoutMs: Argument.Int("timeout-ms"),
  probeTimeoutMs: Argument.Int("probe-timeout-ms"),
  host: Argument.Literals("host", ["127.0.0.1", "::1"]).pipe(Argument.withDefault("127.0.0.1")),
}).pipe(
  Command.withHandler(({ port, timeoutMs, probeTimeoutMs, host }) =>
    Effect.promise(async () => {
      const deadline = Date.now() + timeoutMs;
      let refusedOnly = true;
      while (Date.now() < deadline) {
        const result = await probe(port, probeTimeoutMs, host);
        if (result === "ready") return;
        refusedOnly &&= result === "refused";
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // The launcher reads 2 as "nothing listens on this port".
      process.exitCode = refusedOnly ? 2 : 1;
    }),
  ),
);

/** Prints `<pid> <port> <loopback host>` for a live default-home server, or exits 1. */
const runtimePort = Command.make("runtime-port", {
  runtimeFile: Argument.String("runtime-file"),
}).pipe(
  Command.withHandler(({ runtimeFile }) =>
    Effect.sync(() => {
      try {
        // oxlint-disable-next-line effecttsgo/global-json-in-effect -- mirrors the shell snippet's loose parse.
        const runtime = JSON.parse(NodeFS.readFileSync(runtimeFile, "utf8")) as {
          pid?: unknown;
          port?: unknown;
          origin?: unknown;
        };
        const pid = Number(runtime.pid);
        const port = Number(runtime.port);
        if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port)) {
          process.exitCode = 1;
          return;
        }
        const origin = new URL(String(runtime.origin ?? ""));
        const host =
          origin.hostname === "[::1]"
            ? "::1"
            : ["127.0.0.1", "localhost"].includes(origin.hostname)
              ? "127.0.0.1"
              : "";
        if (origin.protocol !== "http:" || !host) {
          process.exitCode = 1;
          return;
        }
        process.kill(pid, 0);
        process.stdout.write(`${pid} ${port} ${host}`);
      } catch {
        process.exitCode = 1;
      }
    }),
  ),
);

const decodeRunningServer = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Number, serverVersion: Schema.String })),
);

/** True when the runtime file names `pid` and a server version at or above `ownVersion`. */
export const keepsRunningServer = (
  runtimeJson: string,
  pid: number,
  ownVersion: string,
  sameBuild = true,
) =>
  Option.match(decodeRunningServer(runtimeJson), {
    onNone: () => false,
    onSome: (runtime) =>
      runtime.pid === pid &&
      isExactServiceVersion(runtime.serverVersion) &&
      compareExactServiceVersions(runtime.serverVersion, ownVersion) >= (sameBuild ? 0 : 1),
  });

// A bundled Linux guest can have the release version and a different executable.
// Only the managed launcher calls keep-server, after checking process ownership.
const bundledGuest = process.env.T3CODE_MCP_GUEST === "1";
const deferGuestUpgrade = process.env.T3CODE_DEFER_UPGRADE === "1";
function compatibleGuest(pid: number, runtimeFile: string) {
  if (!bundledGuest) return true;
  try {
    const owner = NodeFS.readFileSync("/proc/" + pid + "/environ", "utf8")
      .split("\0")
      .find((entry) => entry.startsWith("T3CODE_GITHUB_OWNER="));
    if (
      owner !==
      (process.env.T3CODE_GITHUB_OWNER
        ? "T3CODE_GITHUB_OWNER=" + process.env.T3CODE_GITHUB_OWNER
        : undefined)
    )
      return false;
    const socket = NodePath.join(NodePath.dirname(runtimeFile), "guest-mcp.sock");
    return NodeFS.statSync(socket, { throwIfNoEntry: false })?.isSocket() === true;
  } catch {
    return false;
  }
}
// The packaged Linux guest starts its proxy from the Node main thread.
// A server without a proxy forks providers directly.
function guestLauncherPid(serverPid: number): number | undefined {
  const server = "/proc/" + serverPid;
  try {
    const executable = NodeFS.readlinkSync(server + "/exe");
    const children = NodeFS.readFileSync(server + "/task/" + serverPid + "/children", "utf8");
    for (const pid of children.match(/\d+/g) ?? []) {
      const child = "/proc/" + pid;
      try {
        if (
          NodeFS.readlinkSync(child + "/exe") === executable &&
          NodeFS.readFileSync(child + "/cmdline", "utf8").split("\0")[1] === "__process-launcher" &&
          /^PPid:\s*(\d+)$/m.exec(NodeFS.readFileSync(child + "/status", "utf8"))?.[1] ===
            String(serverPid)
        )
          return Number(pid);
      } catch {
        // A short-lived child may have exited during the scan.
      }
    }
  } catch {
    // Without procfs child information, keep the conservative listener classification.
  }
  return undefined;
}

// Read the live projections even for guests that predate deferred upgrades.
// A missing or locked database is not evidence that it is safe to stop.
export async function guestHasWork(
  runtimeFile: string,
  serverPid?: number,
  services = NodeServices.layer,
) {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(NodePath.join(NodePath.dirname(runtimeFile), "statev2.sqlite"), {
      readOnly: true,
    });
    try {
      const work = db.prepare(`
        WITH background(thread_id, provider_thread_id) AS (
          SELECT thread_id, provider_thread_id FROM orchestration_v2_projection_provider_threads
          WHERE CASE WHEN json_valid(payload_json)
            THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
            ELSE 0 END
          UNION ALL
          -- Native agents can outlive the parent run without a pending task.
          SELECT agent.thread_id, COALESCE(agent.provider_thread_id, run.provider_thread_id)
          FROM orchestration_v2_projection_subagents AS agent
          LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = agent.run_id
          WHERE agent.origin = 'provider_native' AND agent.status IN ('pending','running','waiting')
          UNION ALL
          -- Match pendingBackgroundTurnItems even after the provider settles the run.
          SELECT item.thread_id, COALESCE(item.provider_thread_id, run.provider_thread_id)
          FROM orchestration_v2_projection_turn_items AS item
          LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
          WHERE item.type IN ('command_execution', 'dynamic_tool', 'subagent')
            -- Repeat the shell pending index predicate so SQLite can skip historical items.
            AND item.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
            AND item.status IN ('pending', 'running', 'waiting')
            AND (item.run_id IS NULL OR run.status <> 'rolled_back')
            AND (item.type <> 'dynamic_tool' OR json_type(item.payload_json, '$.input.persistent') IS NOT 'true')
        )
        SELECT 1 FROM orchestration_v2_projection_runs
        WHERE status IN ('queued','preparing','starting','running','waiting')
        UNION ALL
        SELECT 1 FROM background
        JOIN orchestration_v2_projection_threads AS owner ON owner.thread_id = background.thread_id
        LEFT JOIN orchestration_v2_projection_provider_threads AS provider
          ON provider.provider_thread_id = background.provider_thread_id
        WHERE owner.deleted_at IS NULL AND owner.archived_at IS NULL
          -- A shared session may still be live for another thread after detachment.
          AND (provider.provider_session_id IS NULL OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_provider_sessions AS session
            JOIN orchestration_v2_projection_provider_session_bindings AS binding
              ON binding.provider_session_id = session.provider_session_id
            WHERE session.provider_session_id = provider.provider_session_id
              -- Native children inherit a binding even after their parent's turn ends.
              AND binding.thread_id IN (
                WITH RECURSIVE ancestors(thread_id) AS (
                  SELECT owner.thread_id
                  UNION
                  SELECT agent.thread_id FROM ancestors
                  JOIN orchestration_v2_projection_subagents AS agent
                    ON agent.child_thread_id = ancestors.thread_id
                  JOIN orchestration_v2_projection_provider_threads AS child
                    ON child.provider_thread_id = agent.provider_thread_id
                    AND child.thread_id = agent.child_thread_id
                  WHERE agent.origin = 'provider_native'
                    AND child.provider_session_id = provider.provider_session_id
                )
                SELECT thread_id FROM ancestors
              )
              AND session.status NOT IN ('stopped', 'error')
          ))
          AND CASE
            -- A handoff can leave the previous session running independently of
            -- the new provider's turn or rollback. Require a live binding above.
            WHEN background.provider_thread_id <> owner.active_provider_thread_id
              THEN provider.provider_session_id IS NOT NULL
            -- Otherwise match rollbackEndedBackgroundWork for the active provider.
            ELSE
              (SELECT status FROM orchestration_v2_projection_runs
               WHERE thread_id = owner.thread_id ORDER BY ordinal DESC LIMIT 1) IS NOT 'rolled_back'
              OR EXISTS (
                SELECT 1 FROM orchestration_v2_projection_provider_threads AS active
                WHERE active.provider_thread_id = owner.active_provider_thread_id
                  AND active.thread_id = owner.thread_id
                  AND json_type(active.payload_json, '$.rollbackKeptBackgroundWork') = 'true'
              )
          END
        LIMIT 1
      `);
      if (work.get()) return true;
      if (serverPid === undefined) return false;
      const threads = new Set(
        db
          .prepare(`
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND archived_at IS NULL
      `)
          .all()
          .map((row) => ThreadId.make(String(row.thread_id))),
      );
      if (threads.size === 0) return false;
      const { guestMayHaveAgentServer } = await import("../preview/PortScanner.ts");
      const listening = await Effect.runPromise(
        guestMayHaveAgentServer(serverPid, threads, guestLauncherPid(serverPid)).pipe(
          Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(services))),
        ),
      );
      // A new turn can start while the kernel's listener table is being scanned.
      return listening || !!work.get();
    } finally {
      db.close();
    }
  } catch {
    return true;
  }
}
const keepServer = Command.make("keep-server", {
  runtimeFile: Argument.String("runtime-file"),
  pid: Argument.Int("pid"),
}).pipe(
  Command.withHandler(({ runtimeFile, pid }) =>
    Effect.promise(async () => {
      const runtimeJson = NodeFS.existsSync(runtimeFile)
        ? NodeFS.readFileSync(runtimeFile, "utf8")
        : "";
      const compatible = compatibleGuest(pid, runtimeFile);
      const sameBuild =
        compatible &&
        (!bundledGuest || NodeFS.readlinkSync("/proc/" + pid + "/exe") === process.execPath);
      if (keepsRunningServer(runtimeJson, pid, packageJson.version, sameBuild)) return;
      if (
        compatible &&
        bundledGuest &&
        deferGuestUpgrade &&
        Option.getOrUndefined(decodeRunningServer(runtimeJson))?.pid === pid &&
        (await guestHasWork(runtimeFile, pid))
      ) {
        process.stdout.write("deferred");
        return;
      }
      process.exitCode = 1;
    }),
  ),
);

const updateRemaining = Command.make("update-remaining", {
  markerFile: Argument.String("marker-file"),
}).pipe(
  Command.withHandler(({ markerFile }) =>
    DesktopUpdateMarker.DesktopUpdateMarker.use((marker) => marker.remainingWait(markerFile)).pipe(
      Effect.flatMap((remaining) =>
        Effect.sync(() => {
          process.stdout.write(Option.match(remaining, { onNone: () => "", onSome: String }));
        }),
      ),
    ),
  ),
  Command.provide(DesktopUpdateMarker.layer),
);

/** Exits 0 while a server holds this home or a boot service is about to start one. */
const homeOwned = Command.make("home-owned", {
  baseDir: Argument.String("base-dir"),
}).pipe(
  Command.withHandler(({ baseDir }) =>
    Effect.promise(async () => {
      if (!((await serviceLauncherIsServing(baseDir)) || (await stateDirOwned(baseDir)))) {
        process.exitCode = 1;
      }
    }),
  ),
);

/** Prints the hostname of another machine whose server holds this home, or exits 1. */
const ownerElsewhereCommand = Command.make("owner-elsewhere", {
  baseDir: Argument.String("base-dir"),
}).pipe(
  Command.withHandler(({ baseDir }) =>
    Effect.sync(() => {
      const hostname = ownerElsewhere(baseDir);
      if (hostname === undefined) process.exitCode = 1;
      else process.stdout.write(hostname);
    }),
  ),
);

export const sshHelperCommand = Command.make("__ssh-helper").pipe(
  Command.unlisted,
  Command.withSubcommands([
    pickPort,
    waitReady,
    runtimePort,
    updateRemaining,
    homeOwned,
    ownerElsewhereCommand,
    keepServer,
  ]),
);
