// oxlint-disable effecttsgo/node-builtin-import -- Test real Git and ssh-keygen with a disposable local agent.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeProcess from "node:process";
import { it, expect, vi } from "vite-plus/test";
import { prepareGithub } from "./github.ts";
import { signingIdentity, signerArgs, signingEnvironment, startSigner } from "./signing.ts";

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
      const [cmd, ...args] = signerArgs(identity);
      const env = {
        HOME: guest,
        PATH: NodeProcess.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_SSH_COMMAND: "false",
      };
      // Give the broker a real managed process to check, with the same restricted
      // GitHub configuration and environment as the signing Git subprocess.
      const setup = "export T3CODE_GITHUB_OWNER=example\n" + prepareGithub + signingEnvironment;
      const broker = NodeChildProcess.spawn(
        "sh",
        [
          "-ec",
          setup + 'echo $$ > "$HOME/.t3/ssh-launch/devcontainer/pid"\nexec "$@"',
          "sh",
          cmd!,
          ...args,
          "managed",
        ],
        { env },
      );
      stop = await startSigner(broker, identity, () => {});
      const git = (command: string) =>
        exec("sh", ["-ec", setup + "git " + command], { cwd: guest, env });
      await git("init -q");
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
      stop();
      await expect(git("commit -S --allow-empty -m revoked")).rejects.toThrow();
    } finally {
      stop?.();
      agent.kill();
      vi.unstubAllEnvs();
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  },
);
