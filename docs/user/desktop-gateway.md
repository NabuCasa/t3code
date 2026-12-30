# Access a desktop’s environments from another desktop or iPhone

One pairing link adds the source desktop’s connected T3 environments to a second device. This includes the source desktop itself and its active SSH, direct, devcontainer and T3 Connect routes when those hosts permit pairing. The apps on both ends must include this fork’s gateway code. Existing independent connections stay in place.

## Set up the source desktop

For a trusted LAN, open **Settings → Environments → Desktop gateway** in the fork. Select this computer’s private IPv4 address and turn on the gateway. First-time setup uses OpenSSL to create a local certificate. Allow TCP port 47338 on the trusted LAN. Keep the source address stable. Clients can change IP addresses.

Select **Add device**, enter a unique device name, then select **Create link**. Scan the QR code on that device or use **Copy link**. Keep links private. Each grants access to current and future environments, including command execution. Expand **Available environments** to check which hosts are being shared.

**Show link** displays an existing device’s link. **Regenerate** replaces the LAN device key and disconnects the device until it pairs again. On Tailscale, **Regenerate** replaces the pairing link, but existing host sessions can reconnect through the gateway. **Revoke** immediately disconnects that device and blocks access through this gateway. Revoke any independent host sessions separately. Turning off the gateway disconnects everyone and preserves the list for next time. Changes take effect without restarting.

## Alternative setup from the command line

For a custom configuration file or Tailscale, choose one of the following networks. The desktop manages the file selected by `T3_DESKTOP_GATEWAY_CONFIG` when it starts.

### Local network without Tailscale

Reserve a private IPv4 address for the source. Allow TCP port 47338 from those clients on your trusted LAN. Keep this port off the public internet. With Node 24 and OpenSSL installed, run the following on the source desktop. Replace the first two addresses with the source's LAN IP and the remaining arguments with client names.

```sh
node --experimental-transform-types scripts/desktop-gateway.mjs --lan \
  "$HOME/.t3-desktop-gateway.json" 192.168.2.12 192.168.2.12 Framework iPhone
```

The first address selects the interface. The second goes into the link and can also be a resolvable name such as `bluefin.local`. The command creates a private key and certificate next to the configuration. The fork's iPhone and desktop clients check the certificate fingerprint from the QR code before sending credentials. No system certificate installation is needed. Keep the key private. Each link is a reusable bearer credential. Anyone with a copy can use it from any reachable address. Upgrade the host first. Existing IP rules retire automatically when the updated desktop or iPhone app authenticates with its saved key. Until then, older clients still require their configured address. Tailscale mode continues to use tailnet addresses. If you replace the certificate, forget the gateway and remove its saved routes before pairing with the new links.

### Tailscale

Use Tailscale on all devices. Allow the clients to reach TCP port 47338 on the source desktop inside the tailnet. Enable MagicDNS and HTTPS certificates in the tailnet. The clients require a trusted HTTPS certificate for the source desktop’s full Tailscale DNS name. Keep the port private. The shared IPv4 address range alone cannot establish that a network is using Tailscale.

From this checkout with Node 24, run the command below. Replace the example DNS name with the name of your source desktop and the example addresses with the Tailscale IPv4 addresses of the second desktop and the iPhone. Omit the last address for desktop only.

```sh
umask 077
dns=bluefin.example.ts.net
tailscale cert --cert-file "$HOME/.t3-gateway.crt" --key-file "$HOME/.t3-gateway.key" "$dns"
node --experimental-transform-types scripts/desktop-gateway.mjs \
  "$HOME/.t3-desktop-gateway.json" "$(tailscale ip -4)" "$dns" \
  "$HOME/.t3-gateway.crt" "$HOME/.t3-gateway.key" 100.64.1.2 100.64.1.3
```

### Start the gateway on either network

Keep the output private. Each device gets its own link and QR code. Each grants access to request new sessions, including command execution, on current and future hosts. Only include devices you trust with that access. The command creates a private file and refuses to overwrite it. Renew the certificate before it expires and restart the desktop after replacing the certificate files. Older HTTP configurations and links are unsupported. Remove any old HTTP routes and generate a new configuration before pairing again.

Fully quit the previous desktop instance before launching the fork. From a source checkout with dependencies installed and the [desktop prerequisites](../operations/00_development.md#linux-appimage-prerequisites), run the following in another terminal.

```sh
pnpm exec vp run build:desktop:bundle
T3_DESKTOP_GATEWAY_CONFIG="$HOME/.t3-desktop-gateway.json" pnpm exec vp run start:desktop
```

Wait for the environments to connect. Keep the source desktop open while using the gateway.

## Pair the second desktop

On Linux and macOS, the LAN bridge accepts connections only from the desktop user’s OS account. It refuses connections when it cannot verify ownership. On other platforms, including Windows, use LAN pairing only on computers where you trust all local users. Other accounts can use the local bridge with the paired device’s permissions.

1. Run the same fork on the second desktop. It needs no gateway configuration file.
2. Open **Settings → Environments → Add environment → Remote link**.
3. Paste the complete link for the second desktop in the host field. Leave agent access unchecked and select **Add environment**.
4. Check the environment list and open threads on two different hosts.

The client checks for new hosts on startup, when connectivity returns and about once a minute. Discovery works even if all hosts are offline or already connected directly. Pair again with a replacement link to rotate the saved key without replacing existing sessions. To repair a revoked or expired session, use the pairing action for that specific environment with the current gateway link. To stop discovery on that device, open **Settings → Environments → Desktop gateways** and select **Forget** next to the gateway address. This removes the discovery credential and keeps only the transport key needed by existing sessions. Each host issues the client its own session. The source desktop retains its SSH keys and session credentials. An offline host, an environment reached through another gateway or a session without permission to issue a standard pairing code can be skipped. Previously saved hosts can remain visible offline.

## Pair an iPhone

Use **Settings → Environments → Add environment** in the fork’s iPhone app and scan the QR code for the phone. Allow local network access and connect. Both the React Native and Nitro iPhone clients require a native build of this fork for LAN pairing. The App Store build lacks gateway discovery. Android clients lack the pinned LAN bridge.

## Install the iPhone client

On a Mac with Xcode, sign in to your Apple account in Xcode and connect your iPhone. Use the same checkout on both machines, install the workspace dependencies with pnpm, then run this from the repository root. Replace the bundle ID with one you control.

```sh
cd apps/mobile
T3CODE_IOS_PERSONAL_TEAM=1 \
T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID=com.example.t3gateway \
T3CODE_MOBILE_UPDATES_ENABLED=0 \
pnpm run ios:release --device
```

This uses the fork's [Personal Team build](../../apps/mobile/README.md) without push notifications, widgets, the share extension or native Apple sign-in. Disabling upstream updates keeps the gateway code installed. Select your iPhone and signing team if Xcode asks. The release script regenerates the native iOS project, so save any manual changes to it first.

## Revoke access

Use **Revoke** in the desktop gateway settings. For a lost device, remove it from the network and revoke its sessions under **Sharing & access** on each host. Rotating a pairing key alone leaves existing sessions valid.
