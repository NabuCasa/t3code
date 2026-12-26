// oxlint-disable effecttsgo/node-builtin-import -- A private docker exec pipe carries the host credential only for the lifetime of an approved connection.
import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";
import * as NodeReadline from "node:readline";
import { remoteHome } from "./runtime.ts";
import * as NodeTimers from "node:timers";

// Only T3's child processes pick up this wrapper. No changes to gh's config or the user's shell.
export const prepareGithub = String.raw`set -eu
bin="$HOME/.t3/ssh-launch/devcontainer/bin"
umask 077
if [ -n "$(printenv T3CODE_GITHUB_OWNER || true)" ]; then
  bin="$bin-$T3CODE_GITHUB_OWNER"
  mkdir -p "$bin"
  unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN GH_HOST SSH_AUTH_SOCK GIT_ASKPASS SSH_ASKPASS GIT_CONFIG_PARAMETERS
  export GH_CONFIG_DIR="$bin/../gh-restricted" GH_PROMPT_DISABLED=1
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND=false
  export GIT_CONFIG_COUNT=5 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0=''
  export GIT_CONFIG_KEY_1=credential.https://github.com.helper GIT_CONFIG_VALUE_1="$bin/git-credential-t3"
  export GIT_CONFIG_KEY_2=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_2=git@github.com:
  export GIT_CONFIG_KEY_3=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_3=ssh://git@github.com/
  # The guest user may not own the bind mount, and global config is off. Trust only this checkout.
  export GIT_CONFIG_KEY_4=safe.directory GIT_CONFIG_VALUE_4="$(pwd -P)"
  cat > "$bin/git-credential-t3.next.$$" <<'HELPER'
#!/bin/sh
set -eu
[ "$1" = get ] || exit 0
protocol= host=
while IFS= read -r line && [ -n "$line" ]; do
  case "$line" in
    protocol=https) protocol=https ;;
    host=github.com) host=github.com ;;
  esac
done
[ "$protocol" = https ] && [ "$host" = github.com ] || exit 1
token=$("$(dirname "$0")/gh" auth token --hostname github.com)
printf 'username=x-access-token\npassword=%s\n' "$token"
HELPER
  chmod 700 "$bin/git-credential-t3.next.$$"
  mv "$bin/git-credential-t3.next.$$" "$bin/git-credential-t3"
fi
mkdir -p "$bin"
cat > "$bin/gh.next.$$" <<'WRAPPER'
#!/usr/bin/perl
use IO::Socket::UNIX;
my $base = "$ENV{HOME}/.t3/ssh-launch/devcontainer";
# Integrated terminals strip T3CODE_* variables. Bind the mode to the executable path.
my ($owner) = $0 =~ m{/bin-([a-z0-9-]+)/gh$};
$ENV{PATH} = join(":", grep { $_ ne "$base/bin" && $_ ne "$base/bin-$owner" } split /:/, $ENV{PATH});
# GH_TOKEN also applies to *.ghe.com. Keep enterprise and ambiguous
# destinations on the guest's own credentials, before opening the socket.
sub github_com {
  my ($host, $repo) = (undef, $ENV{GH_REPO});
  for (my $i = 0; $i < @ARGV; $i++) {
    my $arg = $ARGV[$i];
    if ($arg =~ /^(?:--host(?:name)?|-h)$/) {
      $host = $ARGV[++$i] // "";
    } elsif ($arg =~ /^(?:--host(?:name)?=|-h=?)(.*)$/) {
      $host = $1;
    } elsif ($arg eq "--repo" || $arg eq "-R") {
      $repo = $ARGV[++$i];
    } elsif ($arg =~ /^(?:--repo=|-R=?)(.+)$/) {
      $repo = $1;
    }
    return 0 if defined($host) && lc($host) ne "github.com";
  }
  return 0 if grep { /(?:\.ghe\.com|github\.localhost)(?:[:\/]|$)/i } (@ARGV, $ENV{GH_REPO} // "");
  return 0 if $repo && $repo =~ m{^(?:https?://)?([^/]+)/[^/]+/[^/]+}i && lc($1) ne "github.com";
  return 1 if defined $host;
  return 0 if $ENV{GH_HOST} && lc($ENV{GH_HOST}) ne "github.com";
  # gh can infer its host from a saved login or a repository remote.
  my $config = $ENV{GH_CONFIG_DIR} || (($ENV{XDG_CONFIG_HOME} || "$ENV{HOME}/.config") . "/gh");
  if (-e "$config/hosts.yml") {
    open my $file, "<", "$config/hosts.yml" or return 0;
    while (<$file>) { return 0 if /^(?!github\.com:)\S+:/i; }
  }
  if (open my $git, "-|", "git remote -v 2>/dev/null") {
    while (<$git>) {
      return 0 if m{^\S+\s+(?:[a-z]+://)?(?:[^/\s@]+@)?([^/:\s]+)[:/]}i && lc($1) ne "github.com";
    }
  }
  return 1;
}
# A named token lookup belongs to the guest's own gh store even if the
# broker is temporarily unable to obtain a token.
my $named = @ARGV >= 3 && $ARGV[0] eq "auth" && $ARGV[1] eq "token" &&
  grep { /^(?:--user(?:=|$)|-u)/ } @ARGV;
my $path = $owner ? "$base/github-$owner.sock" : "$base/github.sock";
if ($owner) {
  delete @ENV{qw(GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN)};
  die "Restricted GitHub credential unavailable" if $named || !github_com();
}
if (!$named && !$ENV{GH_TOKEN} && !$ENV{GITHUB_TOKEN} && -S $path && ($owner || github_com()) &&
    (my $socket = IO::Socket::UNIX->new(Peer=>$path))) {
  my $token = <$socket>;
  die "Host GitHub authentication unavailable" unless $token && $token =~ /^\S+$/;
  chomp $token;
  # The saved login would cause T3 to request the guest token by name.
  exit 1 if join(" ", @ARGV) eq "config get user --host github.com";
  $ENV{GH_TOKEN}=$token;
  close $socket;
} elsif ($owner) {
  die "Restricted GitHub credential unavailable";
}
exec "gh", @ARGV or die "Install GitHub CLI in the devcontainer";
WRAPPER
chmod 700 "$bin/gh.next.$$"
mv "$bin/gh.next.$$" "$bin/gh"
export T3CODE_GH_WRAPPER_DIR="$bin"
export PATH="$bin:$PATH"
umask 022
`;

// The launcher may adopt a newer or independently running server. Never report
// a successful grant unless the running server uses the same credential socket.
export const verifyGithubMode = String.raw`
info=$("$T3CODE_HOME/ssh-launch/devcontainer/run-t3.sh" __ssh-helper runtime-port "$T3CODE_HOME/userdata/server-runtime.json")
pid=$(printf %s "$info" | cut -d " " -f 1)
if ! perl -e '
  open my $file, "<", "/proc/$ARGV[0]/environ" or exit 1;
  local $/ = "\0";
  my ($owner, $wrapper, $path) = ("", "", "");
  while (<$file>) {
    chomp;
    $owner = $1 if /^T3CODE_GITHUB_OWNER=(.*)$/;
    $wrapper = $1 if /^T3CODE_GH_WRAPPER_DIR=(.*)$/;
    $path = $1 if /^PATH=(.*)$/;
  }
  exit 1 unless $wrapper && $wrapper eq $ENV{T3CODE_GH_WRAPPER_DIR} && index("$path:", "$wrapper:") == 0;
  exit($owner eq ($ENV{T3CODE_GITHUB_OWNER} // "") ? 0 : 1);
' "$pid"; then
  echo "Stop the existing guest T3 server before changing GitHub access." >&2
  exit 1
fi
`;

const broker = String.raw`use IO::Socket::UNIX; use IO::Select;
$|=1; $SIG{PIPE}="IGNORE"; umask 0077;
my $path="$ENV{HOME}/.t3/ssh-launch/devcontainer/$ARGV[0]";
unlink $path if -S $path;
my $server=IO::Socket::UNIX->new(Local=>$path,Listen=>8) or die;
my $sel=IO::Select->new(\*STDIN,$server);
print "ready\n";
while(1) {
  for my $src ($sel->can_read) {
    exit 0 if fileno($src)==0;
    my $client=$server->accept or next;
    print "token\n";
    my $line=<STDIN>;
    exit 0 unless defined $line;
    print $client $line;
    close $client;
  }
}`;

function hostToken() {
  const {
    PATH,
    HOME,
    USER,
    LANG,
    XDG_RUNTIME_DIR,
    DBUS_SESSION_BUS_ADDRESS,
    GH_CONFIG_DIR,
    XDG_CONFIG_HOME,
    T3_PILOT_GH_CONFIG,
  } = NodeProcess.env;
  return new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      "gh",
      ["auth", "token", "--hostname", "github.com"],
      {
        timeout: 10000,
        env: {
          PATH,
          HOME,
          USER,
          LANG,
          XDG_RUNTIME_DIR,
          DBUS_SESSION_BUS_ADDRESS,
          XDG_CONFIG_HOME,
          GH_CONFIG_DIR: T3_PILOT_GH_CONFIG ?? GH_CONFIG_DIR,
          GH_PROMPT_DISABLED: "1",
        },
      },
      (error, stdout) => {
        const token = stdout.trim();
        // Do not silently substitute a stored account for an environment override,
        // or forward an injected credential that was never saved with gh.
        const override = NodeProcess.env.GH_TOKEN || NodeProcess.env.GITHUB_TOKEN;
        if (override && override.trim() !== token)
          reject(new Error("Host GitHub environment token differs from the saved CLI login."));
        else if (error || !/^\S+$/u.test(token))
          reject(new Error("Sign in to GitHub CLI on the host first."));
        else resolve(token);
      },
    );
  });
}

export function githubOwner(folder: string) {
  return new Promise<string | undefined>((resolve) => {
    NodeChildProcess.execFile(
      "git",
      ["-C", folder, "config", "--local", "--no-includes", "--get", "remote.origin.url"],
      { timeout: 3000 },
      (error, stdout) => {
        const match =
          /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9][a-z0-9-]{0,38})\/[\w.-]+\/?$/iu.exec(
            stdout.trim(),
          );
        resolve(error ? undefined : match?.[1]?.toLowerCase());
      },
    );
  });
}

export async function restrictedToken(owner: string, folder: string) {
  if ((await githubOwner(folder)) !== owner)
    throw new Error("GitHub origin changed. Check the approved owner.");
  return new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      "secret-tool",
      ["lookup", "application", "t3code-devcontainer", "owner", owner],
      { timeout: 10000 },
      (error, stdout) => {
        const token = stdout.trim();
        if (error || !/^github_pat_[a-zA-Z0-9_]+$/u.test(token))
          reject(
            new Error(
              "From the T3 Code checkout root on the host, run scripts/t3-github-token.sh " +
                owner +
                ".",
            ),
          );
        else resolve(token);
      },
    );
  });
}

export async function shareGithub(
  id: string,
  user: string,
  onDisconnect: () => void,
  restriction?: { owner: string; folder: string },
  approved: () => boolean = () => true,
) {
  const read = restriction
    ? () => restrictedToken(restriction.owner, restriction.folder)
    : hostToken;
  await read();
  const child = NodeChildProcess.spawn(
    "docker",
    [
      "exec",
      "-i",
      "-u",
      user,
      "-w",
      "/",
      id,
      "perl",
      "-e",
      remoteHome + broker,
      restriction ? "github-" + restriction.owner + ".sock" : "github.sock",
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  const lines = NodeReadline.createInterface({ input: child.stdout });
  let active = true;
  const stop = () => {
    if (!active) return;
    active = false;
    child.stdin.end();
    child.kill();
  };
  return new Promise<() => void>((resolve, reject) => {
    // oxlint-disable-next-line effecttsgo/global-timers -- A failed Docker handshake must close the child process even if no output arrives.
    const timeout = NodeTimers.setTimeout(fail, 10000);
    let ready = false;
    function fail() {
      NodeTimers.clearTimeout(timeout);
      if (active && ready) onDisconnect();
      stop();
      reject(new Error("Cannot share GitHub access with this devcontainer."));
    }
    child.stdin.on("error", fail);
    lines.on("error", fail);
    child.once("error", fail).once("close", fail);
    lines.on("line", (line) => {
      if (line === "ready") {
        NodeTimers.clearTimeout(timeout);
        ready = true;
        resolve(stop);
      } else if (line === "token" && active) {
        void read()
          .catch(() => "")
          .then((token) => {
            if (active) child.stdin.write((approved() ? token : "") + "\n");
          });
      }
    });
  });
}
