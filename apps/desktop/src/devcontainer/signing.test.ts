// oxlint-disable effecttsgo/node-builtin-import -- Test real Git and ssh-keygen with a disposable local agent.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeProcess from "node:process";
import { it, expect, vi } from "vite-plus/test";
import { prepareGithub } from "./github.ts";
import {
  prepareSigningArgs,
  signingIdentity,
  installSigningArgs,
  signerArgs,
  signingEnvironment,
  startSigner,
  validSigningObject,
} from "./signing.ts";

it.skipIf(NodeProcess.platform !== "linux")(
  "signs Git commits and tags with a pinned host key without guest agent access",
  async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-sign-test-"));
    const guest = home + "/guest";
    const socket = home + "/agent";
    const exec = NodeUtil.promisify(NodeChildProcess.execFile);
    const run = (cmd: string, ...args: string[]) => exec(cmd, args, { cwd: home });
    const agent = NodeChildProcess.spawn("ssh-agent", ["-D", "-a", socket]);
    let stop: (() => void) | undefined;
    try {
      vi.stubEnv("HOME", home);
      vi.stubEnv("GIT_CONFIG_GLOBAL", home + "/.gitconfig");
      vi.stubEnv("SSH_AUTH_SOCK", socket);
      await NodeFSP.mkdir(guest + "/.t3/ssh-launch/devcontainer", { recursive: true });
      await run("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", "key");
      await run("ssh-add", "key");
      const pub = (await NodeFSP.readFile(home + "/key.pub", "utf8")).trim();
      await NodeFSP.writeFile(
        home + "/.gitconfig",
        "[user]\nname = Example\nemail = test@example.org\nsigningKey = " + pub + "\n",
      );
      const identity = await signingIdentity();
      // Docker may deliver the handshake and first request in one stdout chunk.
      const echo = NodeChildProcess.spawn("cat");
      const signing = startSigner(echo, identity, () => {});
      try {
        const hash = "a".repeat(40);
        const actor = "Example <test@example.org> 1700000000 +0000";
        const commit =
          `tree ${hash}\n` +
          `parent ${hash}\n`.repeat(200) +
          `author ${actor}\ncommitter ${actor}\n\nmerge\n`;
        const response = new Promise<string>((resolve) => {
          echo.stdin.once("finish", () => resolve(""));
          vi.spyOn(echo.stdin, "write").mockImplementation((chunk) => {
            resolve(Buffer.from(String(chunk), "base64").toString());
            return true;
          });
        });
        echo.stdout.emit(
          "data",
          Buffer.from("ready\n" + Buffer.from(commit).toString("base64") + "\n"),
        );
        stop = await signing;
        expect(await response).toContain("BEGIN SSH SIGNATURE");
      } finally {
        stop?.();
        echo.kill();
      }

      const env = {
        HOME: guest,
        PATH: NodeProcess.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_SSH_COMMAND: "false",
      };
      // Give the broker a real managed process to check, with the same restricted
      // GitHub configuration and environment as the signing Git subprocess.
      const setup =
        "export T3CODE_GITHUB_OWNER=example\n" + prepareGithub + signingEnvironment(true);
      const stale = guest + "/.t3/ssh-launch/devcontainer/signing.config";
      await NodeFSP.writeFile(stale, "[commit]\n gpgsign = true\n");
      await exec("sh", ["-ec", signingEnvironment(false)], { env });
      await expect(NodeFSP.stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
      const recordPid = 'echo $$ > "$HOME/.t3/ssh-launch/devcontainer/pid"\nexec "$@"';
      await expect(
        exec("sh", ["-ec", recordPid, "sh", ...prepareSigningArgs], { env }),
      ).rejects.toMatchObject({
        stderr: expect.stringMatching(
          /^This T3 server started without Git signing support.*Restart the devcontainer.*reconnect in T3 Desktop.*enable Git signing again.*new terminal/,
        ),
      });
      await expect(NodeFSP.stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
      const managed = setup + recordPid;
      const git = (command: string) =>
        exec("sh", ["-ec", setup + "git " + command], { cwd: guest, env });
      await git("init -q");
      await git(
        "-c user.name=Guest -c user.email=guest@example.org commit --allow-empty -m initial",
      );
      await exec("sh", ["-ec", managed, "sh", ...prepareSigningArgs], { env });
      const local = "-c user.name=Guest -c user.email=guest@example.org ";
      await expect(git(local + "commit --allow-empty -m pending")).rejects.toThrow();
      await expect(git(local + "tag -m pending pending")).rejects.toThrow();
      await exec("sh", ["-ec", managed, "sh", ...installSigningArgs(identity)], { env });
      const launch = () =>
        NodeChildProcess.spawn("sh", ["-ec", managed, "sh", ...signerArgs], { env });
      const broker = launch();
      stop = await startSigner(broker, identity, () => {});
      expect((await git("config --get credential.https://github.com.helper")).stdout).toContain(
        "git-credential-t3",
      );
      expect((await git("config user.email")).stdout.trim()).toBe("test@example.org");
      await git("commit --allow-empty -m signed");
      await git("tag -m annotated example");
      await NodeFSP.writeFile(guest + "/allowed", "test@example.org " + pub + "\n");
      await git("-c gpg.ssh.allowedSignersFile=allowed verify-commit HEAD");
      await git("-c gpg.ssh.allowedSignersFile=allowed verify-tag example");
      await expect(
        git("-c user.email=other@example.org commit --allow-empty -m denied"),
      ).rejects.toThrow();
      const crashed = new Promise<void>((resolve) => broker.once("close", () => resolve()));
      broker.kill("SIGKILL");
      await crashed;
      await expect(git("commit --allow-empty -m disconnected")).rejects.toThrow();
      const restarted = launch();
      stop = await startSigner(restarted, identity, () => {});
      await git("commit --allow-empty -m restarted");
      await git("-c gpg.ssh.allowedSignersFile=allowed verify-commit HEAD");
      const closed = new Promise<void>((resolve) => restarted.once("close", () => resolve()));
      stop();
      await closed;
      // A desktop shutdown is not a revocation. Even with a usable local
      // identity, Git must refuse both operations while the signer is down.
      await expect(git(local + "commit --allow-empty -m disconnected")).rejects.toThrow();
      await expect(git(local + "tag -m disconnected offline")).rejects.toThrow();
      await exec("sh", ["-ec", signingEnvironment(false)], { env });
      await expect(NodeFSP.stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
      // Simulate an already dispatched docker exec reaching the guest after cleanup.
      await expect(
        exec("sh", ["-ec", managed, "sh", ...signerArgs], { env, timeout: 3000 }),
      ).rejects.toMatchObject({ stderr: "Git signing is not configured.\n" });
      await expect(NodeFSP.stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(
        NodeFSP.stat(guest + "/.t3/ssh-launch/devcontainer/git-sign"),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await git(local + "commit --allow-empty -m unsigned");
      await git(local + "tag -m unsigned offline");
      await expect(git("commit -S --allow-empty -m revoked")).rejects.toThrow();
    } finally {
      stop?.();
      agent.kill();
      vi.unstubAllEnvs();
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  },
);

it("rejects incomplete Git objects before signing", () => {
  const identity = { name: "Test", email: "test@example.org", key: "", pin: "" };
  const actor = "Test <test@example.org> 1700000000 +0000";
  const hash = "a".repeat(40);
  for (const object of [
    `tree ${hash}\ncommitter ${actor}\n\nmessage`,
    `tree ${hash}\nauthor ${actor}\ncommitter ${actor}`,
    `tree ${hash}\nauthor ${actor}\n\ncommitter ${actor}`,
    `tree ${hash}\nauthor ${actor}\ncommitter ${actor}\n arbitrary continuation\n\nmessage`,
    `tree ${hash}\nauthor ${actor}\ncommitter ${actor}\ngpgsig unexpected\n\nmessage`,
    `object ${hash}\ntagger ${actor}\n\nmessage`,
    `object ${hash}\ntype commit\ntagger ${actor}\n\nmessage`,
  ]) {
    expect(validSigningObject(Buffer.from(object), identity)).toBe(false);
  }
});

it("cancels a partial broker handshake without retrying or processing late data", async () => {
  const identity = { name: "Test", email: "test@example.org", key: "", pin: "" };
  const child = NodeChildProcess.spawn(NodeProcess.execPath, ["-e", "process.stdin.resume()"]);
  const approval = new AbortController();
  const disconnected = vi.fn();
  const write = vi.spyOn(child.stdin, "write");
  try {
    const ready = startSigner(child, identity, disconnected, approval.signal);
    child.stdout.emit("data", Buffer.from("rea"));
    approval.abort();
    child.stdout.emit("data", Buffer.from("dy\nYWJj\n"));
    await expect(ready).rejects.toThrow("cancelled");
    expect(child.killed).toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(disconnected).not.toHaveBeenCalled();
  } finally {
    child.kill();
  }
});

it("requires the pinned tagger identity without lossy UTF-8 decoding", () => {
  const identity = { name: "A\uFFFD", email: "test@example.org", key: "", pin: "" };
  const header = `object ${"a".repeat(40)}\ntype commit\ntag release\ntagger A`;
  const suffix = " <test@example.org> 1700000000 +0000\n\nrelease";
  expect(validSigningObject(Buffer.from(header + "\uFFFD" + suffix), identity)).toBe(true);
  expect(validSigningObject(Buffer.from(header + "B" + suffix), identity)).toBe(false);
  const malformed = Buffer.concat([Buffer.from(header), Buffer.from([255]), Buffer.from(suffix)]);
  expect(validSigningObject(malformed, identity)).toBe(false);
});
