// oxlint-disable effecttsgo/node-builtin-import -- Desktop owns the OpenSSH subprocess and Docker stdio.
import * as NodeBuffer from "node:buffer";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";
import * as NodeUtil from "node:util";
import { remoteHome } from "./runtime.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const limit = 4 * 1024 * 1024;

// Read the desktop user's config away from the guest-controlled checkout. Only
// accept a public key literal. Never pass a guest key path or executable to SSH.
export async function signingIdentity() {
  const options = { cwd: NodeOS.homedir(), timeout: 5000 };
  const read = async (key: string) =>
    (await exec("git", ["config", "--get", "user." + key], options)).stdout.trim();
  const [name, email, literal] = await Promise.all([
    read("name"),
    read("email"),
    read("signingkey"),
  ]).catch(() => {
    throw new Error("Configure your desktop Git name, email and SSH signing public key first.");
  });
  const [type, blob] = literal.replace(/^key::/u, "").split(/\s+/u);
  if (
    !name ||
    !email ||
    /[\r\n<>]/u.test(name + email) ||
    !type ||
    !blob ||
    !/^(ssh-|ecdsa-|sk-)/u.test(type)
  )
    throw new Error("Use an SSH public key literal for the desktop Git signing key.");
  const key = type + " " + blob;
  const keys = await exec("ssh-add", ["-L"], options).catch(() => null);
  if (!keys?.stdout.split("\n").some((line) => line === key || line.startsWith(key + " ")))
    throw new Error("Unlock the desktop SSH agent and check the Git signing key.");
  const fp = NodeCrypto.createHash("sha256")
    .update(Buffer.from(blob, "base64"))
    .digest("base64")
    .replace(/=+$/u, "");
  return { name, email, key, pin: name + " <" + email + "> · SHA256:" + fp };
}
type Identity = Awaited<ReturnType<typeof signingIdentity>>;

// This is a Git signing endpoint. Every process in the container can submit
// commits or annotated tags, but it cannot send SSH-agent protocol messages.
export function validSigningObject(data: Buffer, identity: Identity) {
  const end = data.indexOf("\n\n");
  if (end < 0 || data.includes(0) || !NodeBuffer.isUtf8(data.subarray(0, end))) return false;
  const header = data.toString("utf8", 0, end);
  let offset = 0;
  function next() {
    const newline = header.indexOf("\n", offset);
    const line = header.slice(offset, newline < 0 ? undefined : newline);
    offset = newline < 0 ? header.length : newline + 1;
    return line;
  }
  const first = /^(tree|object) ([a-f0-9]{40}|[a-f0-9]{64})$/u.exec(next());
  if (!first) return false;
  const commit = first[1] === "tree";
  if (commit) {
    while (header.startsWith("parent ", offset)) {
      const parent = next().slice(7);
      if (parent.length !== first[2]?.length || !/^[a-f0-9]+$/u.test(parent)) return false;
    }
    if (!/^author [^<>]* <[^<>]*> -?\d+ [+-]\d{4}$/u.test(next())) return false;
  } else {
    if (!/^type (commit|tree|blob|tag)$/u.test(next()) || !/^tag \S+$/u.test(next())) return false;
  }
  const actor = next();
  const prefix = (commit ? "committer " : "tagger ") + identity.name + " <" + identity.email + "> ";
  if (!actor.startsWith(prefix) || !/^\d+ [+-]\d{4}$/u.test(actor.slice(prefix.length)))
    return false;
  // Only accept extra headers Git emits before signing a commit.
  let mergetag = false;
  while (offset < header.length) {
    const line = next();
    if (!commit) return false;
    if (mergetag && line.startsWith(" ")) continue;
    mergetag = /^mergetag object (?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(line);
    if (!mergetag && !/^encoding \S+$/u.test(line)) return false;
  }
  return true;
}

async function sign(data: Buffer, identity: Identity, signal: AbortSignal) {
  if (!validSigningObject(data, identity)) throw new Error("Invalid Git object or identity.");
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-sign-"));
  try {
    const file = NodePath.join(dir, "key.pub");
    await NodeFSP.writeFile(file, identity.key + "\n", { mode: 0o600 });
    const proc = exec("ssh-keygen", ["-Y", "sign", "-U", "-n", "git", "-f", file], {
      signal,
      timeout: 60000,
      maxBuffer: 65536,
    });
    proc.child.stdin?.on("error", () => {}).end(data);
    return (await proc).stdout;
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
}

export const clearSigning =
  'rm -f "$HOME/.t3/ssh-launch/devcontainer/signing.config" "$HOME/.t3/ssh-launch/devcontainer/git-sign" || exit 1';

// Git reads the optional include on each invocation, so revocation doesn't
// require editing the shared checkout or restarting a running terminal.
export const signingEnvironment = (approved: boolean) => `
${approved ? "" : clearSigning}
n=\${GIT_CONFIG_COUNT:-0}
export "GIT_CONFIG_KEY_$n=include.path" "GIT_CONFIG_VALUE_$n=$HOME/.t3/ssh-launch/devcontainer/signing.config"
export GIT_CONFIG_COUNT=$((n+1))
`;

const broker = String.raw`
use strict; use IO::Socket::UNIX; use IO::Select; use MIME::Base64; use File::Temp qw(tempfile);
$|=1; $SIG{PIPE}="IGNORE"; umask 0077;
my $dir="$ENV{HOME}/.t3/ssh-launch/devcontainer";
my $unavailable="Cannot verify the T3 server. Restart the devcontainer, reconnect in T3 Desktop, and try Git signing again.\n";
chdir $dir or die $unavailable;
if ($ARGV[1]) {
  open my $pidfile,"<","pid" or die $unavailable;
  chomp(my $pid=<$pidfile>);
  die $unavailable unless $pid =~ /^\d+$/;
  open my $env,"<","/proc/$pid/environ" or die $unavailable;
  local $/="\0";
  die "This T3 server started without Git signing support. Restart the devcontainer, reconnect in T3 Desktop, then enable Git signing again and open a new terminal.\n"
    unless grep { /^GIT_CONFIG_VALUE_\d+=\Q$dir\E\/signing\.config\x00$/ } <$env>;
}
# Normal termination and stalled clients must run the inode-guarded END cleanup.
$SIG{TERM}=$SIG{HUP}=$SIG{ALRM}=sub { exit 0 };
my $socket="signing.sock";
my $config="signing.config";
my $helper="git-sign";
sub install {
  my ($file,$content,$mode)=@_;
  my ($handle,$path)=tempfile("./sign-XXXXXX");
  print $handle $content or die;
  close $handle or die;
  chmod $mode,$path or die;
  rename $path,$file or die;
}
# Require signing before the desktop persists approval. No socket or key
# is available through this step, even if subsequent activation fails.
if (($ARGV[1] || "") eq "prepare") {
  install($config, "[commit]\n gpgsign = true\n[tag]\n gpgsign = true\n[gpg]\n format = ssh\n[gpg \"ssh\"]\n program = /bin/false\n",0600);
  exit 0;
}
# Only the synchronous installer writes defaults. A delayed Docker broker
# can outlive cancellation on the desktop and must never recreate them.
if ($ARGV[1] eq "install") {
install($helper,<<'SIGN',0700);
#!/usr/bin/perl
use strict; use IO::Socket::UNIX; use MIME::Base64; use File::Basename qw(dirname);
exec "ssh-keygen",@ARGV unless $ARGV[0] eq "-Y" && $ARGV[1] eq "sign";
die "Expected Git signing" unless $ARGV[2] eq "-n" && $ARGV[3] eq "git";
my $file=$ARGV[-1];
open my $in,"<",$file or die;
my $bytes=read $in,my $data,4194305;
die "Git object too large" unless $bytes && $bytes<=4194304;
my $conn=IO::Socket::UNIX->new(Peer=>dirname($0)."/signing.sock") or die "Desktop signing unavailable";
print $conn encode_base64($data,""),"\n";
my $reply=<$conn>;
die "Desktop signing denied. Check Git identity and SSH agent." unless $reply && length($reply)>1;
open my $out,">","$file.sig" or die;
print $out decode_base64($reply);
SIGN
install($config,decode_base64($ARGV[0]),0600);
exit 0;
}
die "Git signing is not configured.\n" unless -f $config && -x $helper;
unlink $socket if -S $socket;
my $server=IO::Socket::UNIX->new(Local=>$socket,Listen=>4) or die;
my $inode=(stat $socket)[1];
# A lost connection must leave Git requiring signatures until explicit revocation.
END { if ($inode && ((stat $socket)[1]||0)==$inode) { unlink $socket; } }
my $sel=IO::Select->new(\*STDIN,$server);
print "ready\n";
while(1) {
  for my $src ($sel->can_read) {
    exit 0 if fileno($src)==0;
    my $client=$server->accept or next;
    alarm 75;
    my $request="";
    while(length($request)<5600000 && index($request,"\n")==-1) {
      last unless sysread $client,my $part,65536;
      $request.=$part;
    }
    if ($request =~ /\A[A-Za-z0-9+\/=]+\n\z/) {
      print $request;
      my $response=<STDIN>;
      exit 0 unless defined $response;
      print $client $response;
    }
    close $client;
    alarm 0;
  }
}`;

export function startSigner(
  child: NodeChildProcess.ChildProcess,
  identity: Identity,
  disconnected: () => void,
  approval?: AbortSignal,
) {
  const controller = new AbortController();
  const { signal } = controller;
  return new Promise<() => void>((resolve, reject) => {
    // oxlint-disable-next-line effecttsgo/global-timers -- Bound the Docker broker handshake.
    const timer = NodeTimers.setTimeout(fail, 10000);
    function stop() {
      if (signal.aborted) return;
      approval?.removeEventListener("abort", revoke);
      controller.abort();
      NodeTimers.clearTimeout(timer);
      child.stdin?.end();
      child.kill();
    }
    function revoke() {
      stop();
      reject(new Error("Git signing cancelled."));
    }
    function fail() {
      if (signal.aborted) return;
      stop();
      disconnected();
      reject(
        new Error(
          "Cannot start Git signing. Check that the managed guest server has restarted with signing support.",
        ),
      );
    }
    child.once("error", fail).once("close", fail);
    child.stdin?.on("error", fail);
    if (approval?.aborted) return revoke();
    approval?.addEventListener("abort", revoke, { once: true });
    let ready = false;
    let frame = "";
    let busy = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (signal.aborted) return;
      frame += chunk.toString("ascii");
      if (busy || frame.length > 5600000) return fail();
      if (!ready) {
        const handshake = "ready\n";
        if (frame.length < handshake.length) return;
        if (!frame.startsWith(handshake)) return fail();
        ready = true;
        frame = frame.slice(handshake.length);
        NodeTimers.clearTimeout(timer);
        resolve(stop);
      }
      if (!frame.endsWith("\n")) return;
      const data = Buffer.from(frame, "base64");
      frame = "";
      if (data.length > limit) return fail();
      busy = true;
      void sign(data, identity, signal)
        .catch(() => "")
        .then((signature) => {
          busy = false;
          if (!signal.aborted) child.stdin?.write(Buffer.from(signature).toString("base64") + "\n");
        });
    });
  });
}

export const prepareSigningArgs = ["perl", "-e", remoteHome + broker, "", "prepare"];

export const signerArgs = ["perl", "-e", remoteHome + broker, "", "managed"];

export function installSigningArgs(identity: Identity) {
  const config = `[user]
 name = ${JSON.stringify(identity.name)}
 email = ${JSON.stringify(identity.email)}
 signingkey = "key::${identity.key}"
[gpg]
 format = ssh
[gpg "ssh"]
 program = ~/.t3/ssh-launch/devcontainer/git-sign
[commit]
 gpgsign = true
[tag]
 gpgsign = true
`;
  return ["perl", "-e", remoteHome + broker, Buffer.from(config).toString("base64"), "install"];
}
export function shareSigning(
  id: string,
  user: string,
  identity: Identity,
  approval: AbortSignal,
  disconnected: () => void,
) {
  return startSigner(
    NodeChildProcess.spawn("docker", ["exec", "-i", "-u", user, "-w", "/", id, ...signerArgs], {
      stdio: ["pipe", "pipe", "ignore"],
    }),
    identity,
    disconnected,
    approval,
  );
}
