// oxlint-disable effecttsgo/node-builtin-import -- A private docker exec pipe carries the host credential only for the lifetime of an approved connection.
import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";
import * as NodeReadline from "node:readline";
import { remoteHome } from "./runtime.ts";
import * as NodeTimers from "node:timers";

// Only T3's child processes pick up this wrapper. No changes to gh's config or the user's shell.
export const prepareGithub = String.raw`set -eu
bin="$HOME/.t3/ssh-launch/devcontainer/bin"
mkdir -p "$bin"
umask 077
cat > "$bin/gh.next.$$" <<'WRAPPER'
#!/usr/bin/perl
use IO::Socket::UNIX;
my $base = "$ENV{HOME}/.t3/ssh-launch/devcontainer";
$ENV{PATH} = join(":", grep { $_ ne "$base/bin" } split /:/, $ENV{PATH});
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
if (!$named && !$ENV{GH_TOKEN} && !$ENV{GITHUB_TOKEN} && -S "$base/github.sock" && github_com() &&
    (my $socket = IO::Socket::UNIX->new(Peer=>"$base/github.sock"))) {
  my $token = <$socket>;
  die "Host GitHub authentication unavailable" unless $token && $token =~ /^\S+$/;
  chomp $token;
  # The saved login would cause T3 to request the guest token by name.
  exit 1 if join(" ", @ARGV) eq "config get user --host github.com";
  $ENV{GH_TOKEN}=$token;
  close $socket;
}
exec "gh", @ARGV or die "Install GitHub CLI in the devcontainer";
WRAPPER
chmod 700 "$bin/gh.next.$$"
mv "$bin/gh.next.$$" "$bin/gh"
export T3CODE_GH_WRAPPER_DIR="$bin"
export PATH="$bin:$PATH"
umask 022
`;

const broker = String.raw`use IO::Socket::UNIX; use IO::Select;
$|=1; $SIG{PIPE}="IGNORE"; umask 0077;
my $path="$ENV{HOME}/.t3/ssh-launch/devcontainer/github.sock";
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

export async function shareGithub(id: string, user: string, onDisconnect: () => void) {
  await hostToken();
  const child = NodeChildProcess.spawn(
    "docker",
    ["exec", "-i", "-u", user, "-w", "/", id, "perl", "-e", remoteHome + broker],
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
        void hostToken()
          .catch(() => "")
          .then((token) => {
            if (active) child.stdin.write(token + "\n");
          });
      }
    });
  });
}
