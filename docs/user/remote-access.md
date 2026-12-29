# Remote access

Drive T3 Code from your phone, browser (`app.t3.codes`), or another desktop app while your agents run on a host computer or server. The host must stay awake and running while you work.

## T3 Connect (recommended)

T3 Connect links your host to your other devices without router port-forwarding. When a device can reach the host over your LAN or Tailscale, the desktop and mobile apps connect directly instead, which is faster and allows attachments up to 2 GB. This needs no setup. On Windows, allow T3 Code when Windows Firewall asks.

- **Desktop host**: Open **Settings → Sharing & access**, sign in, and turn on **T3 Connect**. Closing the desktop app's last window stops its local server unless you turn on **Settings → Labs → Keep running in tray** on Windows or Linux; then T3 Code keeps running in the system tray until you choose **Quit** from the tray icon. Use the [background service](./background-service.md) for unattended access.
- **CLI / headless host**: Run `t3 up` (or `t3 connect` / `t3 up --connect --lan --yes` for non-interactive scripts) and complete the printed sign-in link on any device. Check status with `t3 status [--json]`.
- **Other devices**: Sign in to the same T3 Connect account. Every environment on the account is added and connects by itself. To leave one out on a device, switch it off or remove it in **Settings → Environments**. A removed environment stays removed on that device until you add it again or sign out.

On Linux, **Keep running in tray** needs a desktop with a system tray. Without one, closing the window quits T3 Code.

While T3 Code is hidden in the tray, it can still notify you when a thread finishes or needs you. If notifications are off, choose **Turn on notifications** next to the setting.

### Add a machine without signing in on it

On the machine you want to add, run this command with a verified email address on your T3 account. Check the address carefully. Whoever owns it can approve the request and control this machine.

```sh
t3 connect --for you@example.com
```

Save the code the command prints. You can close the terminal. In the T3 Code desktop app, click the T3 Connect notification to review the request. The machine supplies its own name. Only select **Add machine** if the code matches the one you saved. The background service connects it automatically.

Closing the notification, selecting **Not now**, or rejecting a request mutes join notifications for this account on this desktop for 24 hours. Requests made during that time stay silent. To turn off these notifications, go to **Settings → General → Notifications → T3 Connect join requests**.

To review pending requests on any signed-in device, open your account menu → **T3 Connect**. Requests last up to 7 days and can expire earlier if the list fills up. If your request disappears before you approve it, run the command again and compare the new code.

Run `t3 connect request status` to check progress or `t3 connect request cancel` to withdraw the request. If setup fails after the machine uses your approval, run the command again and approve the new code.

### Name your environments

Environments use their machine's name. To rename one on every device, choose **Rename…** from its menu in **Settings → Environments**, run `t3 environment name "Big Box"` on the host, or set `"environmentName"` in its `userdata/settings.json`. Connected devices show the new name right away.

### Approve new devices

By default, any device signed into your T3 Connect account can connect. Turn on **Require approval for new devices** in **Settings → Sharing & access** on the host so new devices must present a short code (valid 10 minutes) that you approve from an existing device or via `t3 auth connect-device approve <code>`. Revoke devices anytime in **Settings → Sharing & access** or `t3 auth connect-device revoke <code>`.

### More machines with T3 Chat

Free T3 Connect accounts can link up to **3 host machines** (phones and browsers don't count). Link a paid T3 Chat account from your account menu → **T3 Chat → Link T3 Chat** to raise the limit to **10** (Pro) or **100** (Premier).

## Pair over a LAN or private network

- **Desktop host**: Enable **Settings → Sharing & access → Network access** (restarts desktop) and create a one-time pairing link.
- **CLI host**: Run `t3 up --lan` (background service) or `t3 serve --lan` (foreground), then run `t3 pair` to generate a QR code / pairing URL (`t3code://pair` opens directly in the desktop app).
- **Hosted web app (`app.t3.codes`)**: Requires an HTTPS endpoint (T3 Connect or Tailscale HTTPS). For plain HTTP on a LAN, open the direct pairing URL in a local browser or pair from the desktop/mobile app. For custom CAs on Android, install the CA certificate in Android security settings.
- **Session lifetime**: Paired devices stay signed in while active; sessions unused for 30 days must re-pair.

### Reach one machine several ways

A host can have multiple routes (LAN, Tailscale, VPN, public URL, SSH, T3 Connect). T3 Code learns LAN and Tailscale routes from any host that has T3 Connect or network access on. It reconnects over the route that worked last, then moves to a higher-priority route once that one is connected, so switching never interrupts your session. Reorder or add routes in **Settings → Environments** (**Add route**).

Routes T3 Code finds for a machine you added through T3 Connect still sign in through T3 Connect, so they stop working within an hour if T3 Connect is unreachable. To make one independent, choose **Pair directly** on that route while you are connected through T3 Connect. The button appears only when the machine runs a T3 Code version that supports it; update the machine if you don't see it. The host then lists this device under **Sharing & access** like any paired device, and you can revoke it there. Signing out of T3 Connect, or switching accounts, removes these routes from the device.

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
- **CLI**: Run `t3 serve --tailscale-serve` or `t3 pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

### Machines that are often offline

T3 Code learns which machines stay online. A machine that is online less than 22 hours on most days, such as a laptop, counts as often offline after two days of use. While another machine is connected or connecting, mobile loads without waiting for it and does not report it as failing to connect. Load balancing picks it only when no other machine can take the thread, also while it is online. There is no setting.

## Open a devcontainer

In T3 Desktop, go to **Settings → Environments → Add environment → Devcontainer**. Choose an existing container or select **Open folder…** and pick a checkout. If there is no matching container, T3 asks before running the Dev Container CLI. Review the repository first because its configuration can run commands on the host. T3 supports both `.devcontainer/devcontainer.json` and `.devcontainer.json`.

Check the folder, user and container ID. Choose **Attach** or **Start and attach**. T3 reuses existing containers without rebuilding them. It installs its matching runtime under the container user’s `~/.t3`, starts or reuses the backend, adds the workspace and pairs the desktop over loopback. Open the project under that environment for its files, terminal, agents and MCP gateway.

- **Requirements**. Docker must be on the desktop app’s PATH. Creation also requires the Dev Container CLI. Use a Linux container with a `devcontainer.local_folder` label matching a bind mount, a POSIX shell and Perl with `IO::Socket::INET`, `IO::Socket::UNIX` and `IO::Select`. T3 uses the last configured remote user or falls back to the container user.
- **Application ports**. T3 uses the local TCP entries in the container metadata’s `forwardPorts`. It skips ignored ports. If a port is busy it chooses another loopback port unless `requireLocalPort` is set. Reopen the devcontainer list to see current mappings. Existing external forwards can occupy a requested port.
- **Restricted GitHub token (Linux)**. Install `secret-tool` on the desktop and run `scripts/t3-github-token.sh OWNER` in a host terminal. Follow the printed GitHub link, select only the repositories you need and enter the fine-grained token at the hidden prompt. The link requests write access to Contents, Issues, Pull requests and Actions, and read access to Commit statuses. Leave account, organization, administration and workflow-file permissions unset. The helper checks the token format only. GitHub enforces its actual grants and any required organization approval.
  - For a github.com HTTPS or SSH origin, choose **Restricted token** beside the detected owner during attachment or under **Host access**. Changing modes may restart the managed guest server. Start a fresh terminal and agent session. Install Git, Perl and `gh` in the container. T3 checks the host checkout’s origin before each lookup. A missing key or changed owner blocks access. Re-run the helper to rotate the key or use `--remove OWNER` to clear it. Revoke old tokens on GitHub.
  - The managed server uses the broker for GitHub requests. Its children get a GitHub CLI wrapper and HTTPS Git helper. Restricted mode disables SSH and global/system Git configuration for those processes. Set commit identity locally if necessary. Any process with socket access can retain this token and use it across **all** selected repositories for the owner. This setting cannot isolate other credentials already present in the container, separate providers, or host tools available via orchestration.
- **Git signing (Linux)**. Set your desktop Git name, email and `user.signingKey` (an SSH public key literal, optionally prefixed with `key::`). Make sure `ssh-add -L` lists the key in the desktop session. In the saved devcontainer’s **Host access** panel, enable **Sign Git commits and tags with desktop identity** and check the fingerprint. Any process in this container can request signatures on commits and annotated tags with that identity, including for other repositories. Only enable this for trusted containers.
  - T3 supplies the identity and signing defaults to Git in managed sessions. Install Perl and OpenSSH in the container. If an older guest server is still running, restart the managed server and open a fresh terminal. GitHub authentication is independent. Restricted mode continues to use HTTPS. T3 does not forward your SSH agent socket or copy private keys.
  - The desktop saves the approval for this container ID and identity. Clear the checkbox to stop signing, including when the container is offline. To change keys, revoke and approve again. Existing signatures remain valid.
- **Host GitHub CLI**. To opt in, select **Share host GitHub CLI access** before attaching. Install `gh` in the container and sign in to GitHub CLI on the host. T3’s server puts a wrapper on its PATH that requests the active github.com token on demand. If the desktop inherits a different `GH_TOKEN` or `GITHUB_TOKEN` from the host, sharing fails until you remove the override or match the saved CLI login’s token. Explicit guest tokens and named CLI accounts take precedence. With enterprise logins or non-GitHub.com remotes, use an explicit `--hostname github.com` for commands such as `gh api` that should use host sharing. Any process in the trusted container with access to the socket can read and retain that token. Only grant access to trusted containers. The encrypted desktop catalog remembers the full Docker ID. Open **Host access** on the environment node and uncheck the box to stop sharing. Revoke any retained token separately. Recreated containers require fresh approval.
- **Recovery**. Desktop restores saved forwards and restarts the backend when it reconnects after a container restart. Opening a thread or a new draft on an enabled devcontainer starts that saved container if needed. A restored foreground thread counts as opening it. Background reconnects leave stopped containers alone. You can also retry the connection from Environments. Closing T3 or switching threads leaves containers running. Removing the environment closes its listeners and leaves the container and its files intact. Revoke sessions under **Settings → Sharing & access**.

## Use desktop orchestration from a guest

In the pilot desktop, open **Settings → Environments**, select the guest, then check **Host access → Share host orchestration**. You can also select it when attaching. The choice is off by default and saved for that runtime and desktop environment. It works independently of GitHub sharing and the Labs MCP gateway.

Start a new agent session on the native guest server. Ask it to use **host-t3-code** to list the desktop’s linked environments, then use the desired environment ID to list projects or launch a thread. The guest’s own T3 tools still target the guest. Each desktop profile has its own links. Link the destination to the pilot first if it only appears in another desktop profile.

Only enable this on trusted guests. Any process there can use the connection to list and read projects and threads, list providers, wait for replies, send messages and launch threads. **Maximum permissions** defaults to **Supervised** for new and existing approvals. Choose **Auto-accept edits**, **Auto** or **Full access** to allow higher modes. Full access permits commands and edits without prompts. The desktop saves this ceiling per guest. Destination link and provider restrictions still apply. Unchecking the box disconnects access. Work already started can continue.

## Share desktop MCP access with a guest

The Linux pilot supports existing devcontainers and running local Docker Sandboxes with static MCP configuration. For a new sandbox, use `sbx create --static-mcp none` with your usual agent and workspace options. Start it before opening the list. The desktop skips stopped sandboxes and ones configured for dynamic MCP discovery.

1. In the desktop’s local environment, enable the MCP gateway in Labs. Configure an HTTP or stdio MCP server in this desktop profile. Sign in for HTTP servers that require OAuth. The pilot has its own profile. It cannot see sign-ins from a separate installation.
2. Open **Settings → Environments → Add environment → Devcontainer**. Check the runtime ID. Sandboxes have an **sbx** prefix. **Attach** installs the matching guest build and can restart the managed T3 backend. If a newer or independently started server lacks guest MCP support, stop that server and reattach with a compatible desktop build. T3 leaves the container, checkout and existing project files in place.
3. Select the desired **host-** servers before attaching, or click the saved node in **Settings → Environments** and expand **Host access** beside **Routes** and **Permissions**. Changes on the saved node apply immediately. Devcontainers also show GitHub access and current port mappings here. Start a new agent session in the guest environment. The agent sees names such as `host-grafana`. The host controls the upstream destination, sign-in and refresh. No host OAuth token is installed in the guest.
4. Uncheck a server or select **Revoke host MCP** to disconnect it. Changing the selection reconnects that guest’s pipe and interrupts its active MCP calls. The encrypted desktop catalog remembers the selected names and address fingerprints. On restart, T3 reconnects only to the same runtime ID and matching server addresses. Missing sign-ins remain saved and retry every 30 seconds. A recreated environment or changed server URL needs a new approval. Removing the environment clears its saved access.

Only one desktop can share tools with a guest at a time. To switch desktops, clear the old desktop’s Host access selections before enabling the new one. Start a new agent session after switching. Older tool URLs cannot follow the new desktop. When upgrading from a build without desktop identity checks, update both the desktop and the guest T3 server before sharing tools.

Treat every process in the guest as trusted with all of the selected server’s tools, including writes. Revocation cannot undo completed actions or erase returned data. MCP approval is independent of GitHub CLI access. Only enabled, environment-wide servers with literal settings and names of at most 43 characters are eligible. HTTP servers without a sign-in, configured headers or OAuth settings can be shared anonymously, including on the LAN. Anonymous access stays anonymous after you sign in. If a server starts requiring OAuth, sign in under **Settings → Tools** on the desktop. Refresh the guest’s **Host access**, check the server marked **Signed in** to replace its anonymous approval, then start a new guest session. For stdio, the desktop starts the saved command on demand for each provider session. Changes to its command, arguments or environment require fresh approval. The bridge supports client requests and notifications, not server-initiated requests or progress streams. The prefix reserves five characters. Avoid collisions with a guest’s own server names.

### Build the Linux pilot guest

Build the desktop and web client and the host server bundle from the same checkout. On Linux x64, run `vp run build:exe` in `apps/server` with the repository’s pinned executable build version of Node. From the repository root run `bash scripts/package-guest.sh` after the desktop build. It uses curl, tar, gzip, sha256sum and patchelf to combine the custom executable with the matching release dependencies. Include `apps/desktop/dist-electron/guest.tar.gz` beside the desktop entry point in either `resources/app.asar` or the pilot’s loose `resources/app` directory. The guest needs glibc, tar, gzip and sha256sum in addition to Perl. Each build is installed under a separate content hash in the guest’s `~/.t3/runtime/pilot` directory.

## Desktop-managed SSH

To pair a second desktop or iPhone with the connected environments in this fork, see [Desktop gateway](./desktop-gateway.md).

In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com`). T3 Code downloads its runtime to `~/.t3/runtime` on the Linux or Apple Silicon macOS host, starts or reuses a server, and manages port forwarding automatically.

- Provider CLIs must be on a non-interactive login shell's `PATH` (check with `ssh user@example.com 'sh -lc "command -v claude codex"'`).
- For 2FA/Duo hosts on macOS/Linux, enable SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.
- Revoke unused SSH sessions in **Settings → Sharing & access** or `t3 auth session revoke <id>`.
- If you open the T3 Code app on the host itself while a server started over SSH uses the host's default T3 home, the app stops that server and uses the home, and the SSH environment reconnects to the app's server. This interrupts work running on that server. A server from a newer T3 Code version is left running, and the app explains how to stop it.

## Browser on a remote environment

Browser tabs belong to the host environment so you and your agents share them from any device.

- **Streaming & local loading**: Web and mobile stream tabs from the host. In the desktop app, tabs you open for a remote environment load locally while routing `localhost` requests to the host over the **preview tunnel** (so element picker and annotations work locally).
- **Port forwarding (desktop)**: Forward any remote host port to your local `localhost` via the thread's **Servers** list or **Forwarded ports** in the command palette (`Cmd/Ctrl-click` forwards and opens in your browser).
- **Open on this device (mobile)**: Tap **Open on this device** on a streamed `localhost` tab or long-press a `localhost` link in chat for native touch scrolling.
- **Disable preview tunnel**: Turn off **Settings → Sharing & access → Preview tunnel** on the host (or via [managed policy](./managed-policy.md#other-capabilities)) to disable port forwarding and **Open on this device** (streamed tabs continue working).
- **Take control**: Click **Take control** before typing into an agent's tab, and release control when done.
- **Local servers**: T3 Code lists listening ports from your terminals and agents as `http://localhost:<port>` (set a script's **Preview URL** for HTTPS or subpaths). Disable discovery with `T3CODE_PORT_DISCOVERY=0`.

### Browser host setup

The first server browser tab downloads ~120 MB headless Chromium (shared with [HTML renders](./html-renders.md)). On Ubuntu 23.10+ or minimal Linux containers, run the one-time setup command on the host:

```sh
sudo t3 browser setup
```

This installs an AppArmor profile for Chrome's sandbox plus missing libraries and fonts. Never run the T3 server as root (Chrome's sandbox rejects root); if sandboxing is impossible on your host, set `T3CODE_SERVER_BROWSER_SANDBOX=0` in the server environment and restart.

## Link another environment

Link two T3 Code machines so agents on one can launch, message, delegate to, and manage threads on the other.

1. On the source machine, open **Settings → Environments → Linked environments → Link** (or drag from one machine's `+` to another on the Environments map, or run `t3 environment link <address> --pairing-code <code> --access <mode>`). Use **Link several…** or `--from <file>` for batch linking. Update both machines first: older versions refuse links unless **Settings → Labs → Linked environments** is on (or `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`).
2. Links are one-way (tick **Also link … back** for two-way) and do not chain. Links expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or **Forget**.

- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.
- **Plain HTTP on a LAN**: A link can use a machine's plain `http://` IP address in a private range (`10.x`, `172.16–31.x`, `192.168.x`) when it is the only kind of address offered. If you also offer an HTTPS, Tailscale, or T3 Connect address, as picking a machine from the list does when it has one, the link uses only that and never falls back to plain HTTP. Forget an existing encrypted link before switching to plain HTTP. Plain HTTP to any other address or hostname is refused, except loopback and Tailscale addresses. If the server sends its requests through a proxy, add the exact LAN address to `NO_PROXY` (ranges like `192.168.0.0/16` don't work). Otherwise the link's credentials pass through the proxy unencrypted.

On the desktop, open **Environments → Add environment → Remote link**. Pair with an HTTPS address or the local end of a stable SSH tunnel. Select **Allow desktop agents and trusted containers to work here with approval** to create a supervised link in the same step. Only grant **Host access** to containers you trust with desktop orchestration. The desktop retains the link credential. Removing the outgoing link stops agent access through it without removing the desktop connection.

The tunnel must be available at the same local address after restart. This option does not create an SSH tunnel or allow plain HTTP over the LAN. If the remote session cannot issue a link code, the desktop connection stays saved and the app reports that agent access was not added.

This fork defaults to `T3CODE_DISABLE_TAILSCALE=1` at desktop startup. The desktop and its managed guest servers skip Tailscale discovery and Serve. Automatic routing also excludes shared IPv4 space (100.64.0.0/10), which can include other VPNs. This setting leaves sandbox networking alone. It does not change OS routes or prevent arbitrary hostnames from resolving through a VPN.

For a peer behind a desktop SSH tunnel, link its loopback address on the desktop. Pairing the UI alone gives no agent link. A guest with host orchestration enabled should use `host-t3-code` to list the desktop’s links and launch threads on the same server.

### Read a linked machine's threads

Open a delegated task or thread link on a linked machine to follow it live (read-only) in the right panel without pairing your client directly. Click **Connect to interact** to pair and take action (one-click if the link has Full access and you can manage access). Files, images, and HTML renders stay on the remote machine until you connect directly.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

A **No project** thread continues in its own new folder under **No project** on the other machine. Update T3 Code on both machines first. The folder can contain up to 10,000 files and folders and must fit in a 50 MiB transfer. Files excluded by `.gitignore`, `.env` files and their variants, and `node_modules` stay behind. The move stops if the folder contains links, special files, nested Git repositories, or names with colons or backslashes. If the other machine treats two names as the same file, the move also stops. In both cases the original thread stays active.

A Git checkout continues in a new worktree of the project with the same repository. After either kind of move, the copy here becomes read-only with a way to open it there.

If the thread's branch is already checked out on the other machine, that checkout is left alone and the new worktree starts without a branch, on the thread's commit. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.

If the other machine's branch is not checked out there and has commits this one lacks, the move is refused and nothing changes on either side. Outside **No project**, the thread's folder must be a Git repository with at least one commit.

Update T3 Code on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `t3code/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.

If the other machine has one of these subagent branches checked out at a different commit, the move is refused. Switch that worktree to another branch before you try again.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or via `t3 auth --help`.

The page covers every environment at once. It lists each client once, with when it last connected to each environment, followed by the pairing links still open. Pick one environment at the top on web and desktop, or in the filter on mobile, to see only that one; on web and desktop this also shows what belongs to that computer, such as network access and its MCP address.

The switches below, such as **Require approval** and the managed tunnel, change every environment shown that allows it. A switch is off and says "Mixed" while environments differ; turning it on turns it on everywhere. Most phones can turn a tunnel off but not on again, so the app asks first.

Open a device to revoke it on every environment shown that lists it and that you can manage. **Sign out all other clients** signs out every client except this one, ends unused pairing links, and breaks the links other machines have to these environments. The app names any environment where a client may still have access, so you can try again there. Clients that only look alike stay separate sessions, because T3 Code can't tell whether they are the same device. If a device you revoke is also listed as a separate client, revoke that one too.

- **Scoped tokens**: Pass `--scope <scope>` (repeatable) to `t3 pair`, `t3 auth pairing create`, or `t3 auth session issue` to restrict permissions (e.g. `orchestration:read`, `source-control:write`, `filesystem:read`, `filesystem:write`, `terminal:operate`, `relay:configure`). Re-pair with a fresh link to change an existing client's scopes.
- **Deregister from T3 Connect**: Open your account menu → **T3 Connect → Deregister** (or `t3 connect unlink` / `t3 connect logout` on CLI hosts). Idle tunnels are automatically cleaned up after 5–10 minutes offline and recreated on reconnect (hosts on older versions offline for 7+ days need an update first).
- Treat pairing URLs and codes as passwords—never paste them into logs or screenshots.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts (if a local background service uses the same T3 home, **Open in** still works locally).

## Troubleshooting

See [T3 Connect troubleshooting](./t3-connect-troubleshooting.md) for step-by-step connection diagnostics, and [Outside agents](./outside-agents.md) for MCP connections.
