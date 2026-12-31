# Remote access

On the host, [install and sign in to an agent](./install.md#providers) and keep the computer awake. Install the [mobile app](./install.md#mobile-app), use [app.t3.codes](https://app.t3.codes) or open T3 Code on another desktop.

## T3 Connect

1. On the host, sign in under **Settings → Sharing & access** and enable **T3 Connect**. On a server run `t3 up` as your normal user, choose T3 Connect and follow the printed sign-in link on any device. Verify with `t3 status`.
2. Sign in to the same account on the other device. Check **Settings → Environments** for the host. If it fails, open [Details](./t3-connect-troubleshooting.md).
3. Keep the desktop app open or install the [background service](./background-service.md) for unattended use. On Windows and Linux with a system tray, **Settings → Labs → Keep running in tray** lets you close the last window.

### Add a machine without signing in on it

Run `t3 connect --for you@example.com` on the new host. **Verify the address first. Its owner can take control of this machine.** In your signed-in account menu → **T3 Connect**, compare the code with the terminal before choosing **Add machine**. Use `t3 connect request status` or `t3 connect request cancel`. Repeat if expired.

Rename a host in **Settings → Environments** or run `t3 environment name "Big Box"`.

### Approve new devices

By default any device signed into your account can connect. Enable **Require approval for new devices** in **Settings → Sharing & access**. Approve the code within ten minutes from an existing device or run `t3 auth connect-device approve <code>` on the host.

### More machines with T3 Chat

Free T3 Connect accounts can link up to **3 host machines** (phones and browsers don't count). Link a paid T3 Chat account from your account menu → **T3 Chat → Link T3 Chat** to raise the limit to **10** (Pro) or **100** (Premier).

## Pair over a LAN or private network

No account required. Only use plain HTTP on a trusted network. **Keep pairing links and codes private.**

1. On desktop enable **Settings → Sharing & access → Network access**, restart and create a one-time pairing link. On a CLI host use `t3 up --lan` or `t3 serve --lan` in the foreground, then `t3 pair`.
2. On the phone add an environment and choose **Scan QR code** or paste the link, then connect. On a computer open the pairing URL. For plain HTTP use the direct URL since [app.t3.codes](https://app.t3.codes) needs HTTPS.
3. After 30 days of inactivity, pair again. For a lost link, [revoke it and any unknown sessions](#manage-or-revoke-access) before making another.

### Reach one machine several ways

Desktop and mobile prefer direct LAN or Tailscale routes when reachable. **Even with T3 Connect, an automatic LAN route can use unencrypted HTTP.** On untrusted networks, turn off desktop **Network access** or [bind the background service to loopback](./background-service.md#local-network-access).

On a trusted network, allow T3 Code through Windows Firewall if prompted. In **Settings → Environments**, use **Add route** or reorder routes. A route discovered through Connect still depends on that login. Choose **Pair directly** while connected for independent authentication. Signing out or switching accounts removes Connect routes from this device.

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

Choose **Settings → Environments → Add environment → SSH** and enter a host or SSH alias. For Duo or 2FA on macOS/Linux enable SSH `ControlMaster` and connect from a terminal first.

- On Linux x64/arm64 or Apple silicon macOS, the host downloads its runtime using `curl` or `wget` and `tar`. Without internet, preinstall the exact `t3` version requested on the host's `PATH` or use a previously cached matching release. Check `ssh user@host 'sh -lc "t3 --version; command -v claude codex"'`.
- Opening desktop on the host can replace the SSH server using the same T3 home and interrupt work. Revoke sessions under **Sharing & access**.

## Browser on a remote environment

On desktop use **Servers** or **Forwarded ports** in the command palette to forward a remote port to localhost. On mobile long-press a localhost link or choose **Open on this device**. Turning off **Settings → Sharing & access → Preview tunnel** on the host disables both. Streamed tabs still work.

### Browser host setup

The first streamed tab downloads about 120 MB of Chromium. On minimal Linux or Ubuntu 23.10+, run `sudo t3 browser setup` once to install libraries, fonts and the sandbox profile. Run T3 Code itself as a regular user.

## Link another environment

To let agents work across machines, open **Settings → Environments → Linked environments → Link** on the source. Select the target and access level. Links are one-way unless you choose **Also link … back**. They don't chain and expire after 30 idle days.

The link and thread permissions both limit access. Below Full access, agents can modify only threads they start and skip project setup scripts. Prefer HTTPS or Tailscale. For a private LAN IP over plain HTTP, put the exact IP in `NO_PROXY` to keep credentials out of proxies. An encrypted link won't fall back to plain HTTP.

On the desktop, open **Environments → Add environment → Remote link**. Pair with an HTTPS address or the local end of a stable SSH tunnel. Select **Allow desktop agents and trusted containers to work here with approval** to create a supervised link in the same step. Only grant **Host access** to containers you trust with desktop orchestration. The desktop retains the link credential. Removing the outgoing link stops agent access through it without removing the desktop connection.

The tunnel must be available at the same local address after restart. This option does not create an SSH tunnel or allow plain HTTP over the LAN. If the remote session cannot issue a link code, the desktop connection stays saved and the app reports that agent access was not added.

This fork defaults to `T3CODE_DISABLE_TAILSCALE=1` at desktop startup. The desktop and its managed guest servers skip Tailscale discovery and Serve. Automatic routing also excludes shared IPv4 space (100.64.0.0/10), which can include other VPNs. This setting leaves sandbox networking alone. It does not change OS routes or prevent arbitrary hostnames from resolving through a VPN.

For a peer behind a desktop SSH tunnel, link its loopback address on the desktop. Pairing the UI alone gives no agent link. A guest with host orchestration enabled should use `host-t3-code` to list the desktop’s links and launch threads on the same server.

### Read a linked machine's threads

Open a remote thread link to follow it read-only. Choose **Connect to interact** for files or actions.

### Continue a thread on another machine

Update both machines. Finish or stop subagents. On an idle thread choose **Continue on another machine** from the menu (long-press on mobile), select the destination and confirm. Choose **Add project and move** to clone a missing project.

The original becomes read-only. Recent messages travel with the thread. Recreate scheduled tasks on the destination.

- **Git** needs a commit. A new worktree receives unpushed commits, edits and new files. Ignored files stay behind. Push first for transfers over 50 MB. An already checked-out branch gives you a detached checkout. A divergent destination branch can block the move.
- Commit and push submodule edits and changed Git LFS content first. Commit parent gitlink changes or avoid **Skip** on the destination. Stage LFS renames, copies and deletions. LFS files arrive as pointers and need Git LFS and a trusted endpoint. LFS inside submodules can't move.
- **No project** allows 10,000 entries and 50 MiB. Ignored files, `.env` variants and `node_modules` stay behind. Links, nested repositories, special files and incompatible names can block transfer.
- Subagent threads stay behind. Check the report for leftover work and `t3code/moved/…` branches. If limited by the link, open the destination and choose **Make it a normal thread** to lift those restrictions.

## Manage or revoke access

In **Settings → Sharing & access** filter to the intended host first. Changes can affect every displayed environment. Revoke unused links and each session for a lost device. **Sign out all other clients** also ends unused pairing links and incoming machine links.

Use `t3 pair --scope orchestration:read` to limit access. Repeat `--scope` for additional permissions. Re-pair to change them. **Account → T3 Connect → Deregister** or `t3 connect unlink` removes the host from Connect. Separately paired devices retain access.

For remote-only desktop use, disable **Settings → Environments → Local environment**.

## Guest links

Enable **Settings → Labs → Guest links** and T3 Connect on the online host. Choose **Share with guest** in the thread menu. The link works in one browser for 24 hours without sign-in.

**Guests see messages, files, reasoning and command output.** They can't browse the workspace or answer approvals. Review each proposed message and attachment before choosing **Send** (runs with the thread's permissions) or **Dismiss**. Choose **Stop sharing** in the thread or **Settings → Sharing & access → Shared threads** to revoke.

## Mobile notifications

Sign in to Connect on the phone and each host. Direct pairing alone doesn't deliver push alerts. Enable **Settings → Sharing & access → Publish agent activity** on each host (shares titles, models and status with the relay) and **Settings → Notifications → Device Notifications** on the phone.

Ordinary alerts are muted in the foreground. Android needs Google Play services. Reopen after a force-stop and check system **Agent alerts**. Enable **Live Activity Updates** on iOS, **Agent Live Updates** on Android 16+ or **Ongoing Agent Activity** on older Android.
