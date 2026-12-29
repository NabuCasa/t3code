// oxlint-disable effecttsgo/node-builtin-import -- the probe under test speaks raw node:http, so the test serves a real truncated response.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { guestHasWork, keepsRunningServer, probe } from "./sshHelper.ts";

it("only permits an automatic upgrade with readable, idle projections", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "guest-work-"));
  const file = NodePath.join(dir, "server-runtime.json");
  const db = new NodeSqlite.DatabaseSync(NodePath.join(dir, "statev2.sqlite"));
  try {
    assert.isTrue(await guestHasWork(file));
    db.exec(`
      CREATE TABLE orchestration_v2_projection_runs(run_id TEXT PRIMARY KEY, status TEXT, thread_id TEXT, ordinal INTEGER, provider_thread_id TEXT);
      CREATE TABLE orchestration_v2_projection_turn_items(thread_id TEXT,run_id TEXT,type TEXT,status TEXT,payload_json TEXT,provider_thread_id TEXT);
      CREATE TABLE orchestration_v2_projection_provider_threads(thread_id TEXT, payload_json TEXT, provider_thread_id TEXT, provider_session_id TEXT);
      CREATE TABLE orchestration_v2_projection_provider_sessions(provider_session_id TEXT PRIMARY KEY, status TEXT);
      CREATE TABLE orchestration_v2_projection_provider_session_bindings(provider_session_id TEXT, thread_id TEXT);
      CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY, deleted_at TEXT, archived_at TEXT, active_provider_thread_id TEXT);
      CREATE TABLE orchestration_v2_projection_subagents(thread_id TEXT, origin TEXT, status TEXT, provider_thread_id TEXT, run_id TEXT, child_thread_id TEXT);
      INSERT INTO orchestration_v2_projection_threads VALUES
        ('live', NULL, NULL, 'active'), ('deleted', 'yesterday', NULL, NULL), ('archived', NULL, 'yesterday', NULL);
    `);
    for (const status of ["queued", "preparing", "starting", "running", "waiting", "completed"]) {
      db.exec("DELETE FROM orchestration_v2_projection_runs");
      db.prepare(
        "INSERT INTO orchestration_v2_projection_runs(run_id,status,thread_id,ordinal) VALUES ('parent', ?, 'live', 1)",
      ).run(status);
      assert.equal(await guestHasWork(file), status !== "completed");
    }
    db.prepare(
      "INSERT INTO orchestration_v2_projection_provider_threads VALUES ('live', ?, 'active', NULL)",
    ).run(JSON.stringify({ pendingBackgroundTasks: [{}] }));
    assert.isTrue(await guestHasWork(file));
    db.exec(
      "UPDATE orchestration_v2_projection_provider_threads SET thread_id = 'deleted', provider_thread_id = 'deleted-provider'",
    );
    assert.isFalse(await guestHasWork(file));

    db.exec(`
      INSERT INTO orchestration_v2_projection_provider_threads VALUES ('live', '{"pendingBackgroundTasks":[]}', 'active', NULL);
      INSERT INTO orchestration_v2_projection_subagents(thread_id,origin,status) VALUES
        ('deleted', 'provider_native', 'running'),
        ('archived', 'provider_native', 'running'),
        ('live', 'provider_native', 'completed');
    `);
    assert.isFalse(await guestHasWork(file));
    for (const status of ["pending", "running", "waiting", "completed"]) {
      db.prepare(
        "UPDATE orchestration_v2_projection_subagents SET status = ? WHERE thread_id = 'live'",
      ).run(status);
      assert.equal(await guestHasWork(file), status !== "completed");
    }

    // Codex can finish the parent turn without adding a task to the provider roster.
    db.exec(`
      INSERT INTO orchestration_v2_projection_turn_items(thread_id,run_id,type,status,payload_json) VALUES
        ('live','parent','command_execution','running','{}');
    `);
    assert.isTrue(await guestHasWork(file));
    db.exec("UPDATE orchestration_v2_projection_turn_items SET status = 'completed'");
    assert.isFalse(await guestHasWork(file));
    db.exec(`
      INSERT INTO orchestration_v2_projection_runs(run_id,status,thread_id,ordinal) VALUES ('rewound','rolled_back','live',0);
      INSERT INTO orchestration_v2_projection_turn_items(thread_id,run_id,type,status,payload_json) VALUES
        ('live','rewound','command_execution','running','{}'),
        ('deleted','parent','command_execution','running','{}'),
        ('archived','parent','command_execution','running','{}'),
        ('live','parent','dynamic_tool','running','{"input":{"persistent":true}}'),
        ('live','parent','plan','running','{}');
    `);
    assert.isFalse(await guestHasWork(file));
    db.exec(
      "INSERT INTO orchestration_v2_projection_turn_items(thread_id,run_id,type,status,payload_json) VALUES ('live',NULL,'dynamic_tool','waiting','{}')",
    );
    assert.isTrue(await guestHasWork(file));
    db.exec(
      "UPDATE orchestration_v2_projection_turn_items SET type='subagent', status='pending' WHERE run_id IS NULL",
    );
    assert.isTrue(await guestHasWork(file));
    db.exec(
      "UPDATE orchestration_v2_projection_turn_items SET status='cancelled' WHERE run_id IS NULL",
    );
    assert.isFalse(await guestHasWork(file));

    // A settled command can leave a server listening in its own process group.
    if (HostProcess.Platform.defaultValue() === "linux") {
      // Limit the real socket table to this fixture. Unrelated inaccessible
      // listeners on the test host would correctly defer a guest upgrade.
      const ports = new Set<number>();
      const services = Layer.effect(
        FileSystem.FileSystem,
        Effect.map(Effect.service(FileSystem.FileSystem), (real) =>
          FileSystem.FileSystem.of({
            ...real,
            readFileString: (path, encoding) => {
              const read = real.readFileString(path, encoding);
              if (!path.startsWith("/proc/net/tcp")) return read;
              return read.pipe(
                Effect.map((table) =>
                  table
                    .split("\n")
                    .filter(
                      (line, i) =>
                        i === 0 ||
                        ports.has(
                          Number.parseInt(line.trim().split(/\s+/)[1]?.split(":")[1] ?? "", 16),
                        ),
                    )
                    .join("\n"),
                ),
              );
            },
          }),
        ),
      ).pipe(Layer.provideMerge(NodeServices.layer));
      const check = (pid: number) => guestHasWork(file, pid, services);
      const child = NodeChildProcess.spawn(
        process.execPath,
        [
          "-e",
          'require("node:net").createServer().listen(0,"127.0.0.1",function(){console.log(this.address().port)})',
        ],
        { detached: true, env: { T3CODE_THREAD_ID: "live" } },
      );
      const exited = NodeEvents.EventEmitter.once(child, "exit");
      try {
        ports.add(Number((await NodeEvents.EventEmitter.once(child.stdout, "data"))[0]));
        vi.stubEnv("T3CODE_PORT_DISCOVERY", "0");
        assert.isTrue(await check(process.ppid));
        // A CLI launched directly by the server isn't an agent-started dev server.
        assert.isFalse(await check(process.pid));
      } finally {
        vi.unstubAllEnvs();
        child.kill();
        await exited;
      }
      assert.isFalse(await check(process.ppid));

      // Model the packaged Linux server's launcher and a provider it started.
      // The provider and its MCP server listen before a separate dev server starts.
      NodeFS.writeFileSync(
        NodePath.join(dir, "__process-launcher"),
        `
        require("node:child_process").spawn(process.execPath, ["provider.cjs"], {stdio:"inherit",detached:true});
      `,
      );
      NodeFS.writeFileSync(
        NodePath.join(dir, "provider.cjs"),
        `
        const start = (env) => require("node:child_process").spawn(process.execPath, ["-e",
          'require("node:net").createServer().listen(0,"127.0.0.1",function(){console.log(this.address().port,process.env.PROVIDER_PORT)});process.stdin.resume().on("end",()=>process.exit())'
        ], {stdio:["pipe","inherit","inherit"], detached:true, env});
        let dev;
        const provider = require("node:net").createServer();
        provider.listen(0, "127.0.0.1", () => {
          process.env.PROVIDER_PORT = provider.address().port;
          const mcp = start({...process.env, T3CODE_MCP_SERVER:"1"});
          process.stdin.once("data", () => { dev = start(process.env); });
          process.stdin.once("end", () => {
            mcp.stdin.end();
            dev?.stdin.end();
            provider.close();
          });
        });
      `,
      );
      const launcher = NodeChildProcess.spawn(process.execPath, ["__process-launcher"], {
        cwd: dir,
        env: { T3CODE_THREAD_ID: "live" },
      });
      const readPorts = async () => {
        const [data] = await NodeEvents.EventEmitter.once(launcher.stdout, "data");
        for (const port of String(data).trim().split(" ")) ports.add(Number(port));
      };
      const launcherExit = NodeEvents.EventEmitter.once(launcher, "exit");
      try {
        await readPorts();
        const idle = await check(process.pid);
        launcher.stdin.write("start");
        await readPorts();
        assert.isFalse(idle);
        assert.isTrue(await check(process.pid));
      } finally {
        launcher.stdin.end();
        await launcherExit;
      }
    }

    // Handoff retains a busy session even after the new provider's run completes.
    db.exec(`
      INSERT INTO orchestration_v2_projection_provider_threads VALUES
        ('live','{"pendingBackgroundTasks":[{"taskId":"job"}]}','previous','shared');
      INSERT INTO orchestration_v2_projection_provider_sessions VALUES ('shared','ready');
      INSERT INTO orchestration_v2_projection_provider_session_bindings VALUES ('shared','other');
    `);
    assert.isFalse(await guestHasWork(file));
    db.exec(
      "INSERT INTO orchestration_v2_projection_provider_session_bindings VALUES ('shared','live')",
    );
    for (const status of ["starting", "ready", "running", "waiting", "stopped", "error"]) {
      db.prepare("UPDATE orchestration_v2_projection_provider_sessions SET status=?").run(status);
      assert.equal(await guestHasWork(file), status !== "stopped" && status !== "error", status);
    }

    // Native children inherit the ancestor session without a direct binding.
    db.exec(`
      INSERT INTO orchestration_v2_projection_threads VALUES
        ('child',NULL,NULL,'pt-child'), ('grandchild',NULL,NULL,'pt-grandchild');
      INSERT INTO orchestration_v2_projection_provider_sessions VALUES ('native','ready');
      INSERT INTO orchestration_v2_projection_provider_session_bindings VALUES ('native','live'),('native','other');
      INSERT INTO orchestration_v2_projection_provider_threads VALUES
        ('child','{}','pt-child','native'), ('grandchild','{}','pt-grandchild','native');
      INSERT INTO orchestration_v2_projection_subagents VALUES
        ('live','provider_native','completed','pt-child','parent','child'),
        ('child','provider_native','completed','pt-grandchild',NULL,'grandchild');
      INSERT INTO orchestration_v2_projection_runs VALUES ('child-run','completed','grandchild',1,'pt-grandchild');
      INSERT INTO orchestration_v2_projection_turn_items VALUES
        ('grandchild','child-run','command_execution','running','{}','pt-grandchild');
    `);
    assert.isTrue(await guestHasWork(file));
    db.exec(
      "UPDATE orchestration_v2_projection_subagents SET origin='app_owned' WHERE child_thread_id='child'",
    );
    assert.isFalse(await guestHasWork(file));
    db.exec(
      "UPDATE orchestration_v2_projection_subagents SET origin='provider_native' WHERE child_thread_id='child'",
    );
    db.exec(
      "DELETE FROM orchestration_v2_projection_provider_session_bindings WHERE provider_session_id='native' AND thread_id='live'",
    );
    assert.isFalse(await guestHasWork(file));

    // A rollback ends stale background work unless the active provider kept it.
    db.exec(`
      INSERT INTO orchestration_v2_projection_runs(run_id,status,thread_id,ordinal) VALUES ('latest','rolled_back','live',2);
      INSERT INTO orchestration_v2_projection_provider_threads VALUES
        ('live','{"rollbackKeptBackgroundWork":true,"pendingBackgroundTasks":[{}]}','old',NULL);
      UPDATE orchestration_v2_projection_provider_threads
        SET payload_json='{"pendingBackgroundTasks":[{}]}' WHERE thread_id='live' AND provider_thread_id='active';
    `);
    assert.isFalse(await guestHasWork(file));
    // Rewinding the new provider does not stop a retained session.
    db.exec("UPDATE orchestration_v2_projection_provider_sessions SET status='ready'");
    assert.isTrue(await guestHasWork(file));
    db.exec(
      `UPDATE orchestration_v2_projection_provider_threads SET payload_json='{}' WHERE provider_thread_id='previous'`,
    );
    assert.isFalse(await guestHasWork(file));
    db.exec(
      `INSERT INTO orchestration_v2_projection_subagents VALUES ('live','provider_native','running','previous',NULL,NULL)`,
    );
    assert.isTrue(await guestHasWork(file));
    db.exec("UPDATE orchestration_v2_projection_subagents SET status='completed'");
    db.exec(
      `INSERT INTO orchestration_v2_projection_turn_items VALUES ('live','parent','command_execution','running','{}','previous')`,
    );
    assert.isTrue(await guestHasWork(file));
    db.exec(
      "DELETE FROM orchestration_v2_projection_provider_session_bindings WHERE thread_id='live'",
    );
    assert.isFalse(await guestHasWork(file));
    db.exec(`UPDATE orchestration_v2_projection_provider_threads
      SET payload_json='{"rollbackKeptBackgroundWork":true,"pendingBackgroundTasks":[{}]}'
      WHERE thread_id='live' AND provider_thread_id='active'`);
    assert.isTrue(await guestHasWork(file));
    db.exec(`UPDATE orchestration_v2_projection_provider_threads
      SET payload_json='{"rollbackKeptBackgroundWork":true}' WHERE thread_id='live' AND provider_thread_id='active'`);
    assert.isFalse(await guestHasWork(file));
    db.exec(
      "UPDATE orchestration_v2_projection_turn_items SET status='running' WHERE run_id IS NULL",
    );
    assert.isTrue(await guestHasWork(file));
    db.exec(
      "UPDATE orchestration_v2_projection_threads SET active_provider_thread_id=NULL WHERE thread_id='live'",
    );
    assert.isFalse(await guestHasWork(file));
  } finally {
    db.close();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
const runtime = (fields: Record<string, unknown>) =>
  JSON.stringify({ version: 1, pid: 42, port: 3773, ...fields });

it("keeps a same-or-newer server and replaces an older or unidentified one", () => {
  assert.isTrue(keepsRunningServer(runtime({ serverVersion: "0.1.6" }), 42, "0.1.6"));
  assert.isTrue(
    keepsRunningServer(runtime({ serverVersion: "0.1.7-nightly.20261102.4080" }), 42, "0.1.6"),
  );
  assert.isFalse(
    keepsRunningServer(runtime({ serverVersion: "0.1.7-nightly.20261102.4080" }), 42, "0.1.7"),
  );
  assert.isFalse(keepsRunningServer(runtime({ serverVersion: "0.1.5" }), 42, "0.1.6"));
  assert.isFalse(keepsRunningServer(runtime({ serverVersion: "0.1.6" }), 7, "0.1.6"));
  assert.isFalse(keepsRunningServer(runtime({}), 42, "0.1.6"));
  assert.isFalse(keepsRunningServer(runtime({ serverVersion: "latest" }), 42, "0.1.6"));
  assert.isFalse(keepsRunningServer("", 42, "0.1.6"));
});

it("upgrades a same-version managed guest when the binary changes and preserves newer versions", () => {
  assert.isFalse(keepsRunningServer(runtime({ serverVersion: "0.1.6" }), 42, "0.1.6", false));
  assert.isTrue(keepsRunningServer(runtime({ serverVersion: "0.1.7" }), 42, "0.1.6", false));
});

it("treats a response cut off mid-body as not ready", async () => {
  const server = NodeHttp.createServer((_request, response) => {
    response.writeHead(200);
    response.write("partial", () => response.socket?.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as NodeNet.AddressInfo;
    assert.strictEqual(await probe(port, 500), "not-ready");
  } finally {
    server.close();
  }
});
