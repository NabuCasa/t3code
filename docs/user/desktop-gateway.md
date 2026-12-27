# Pair an iPhone with the desktop SSH gateway

This fork can send an iPhone's T3 requests through the desktop's active SSH forwards. Pair Bluefin itself as usual and keep that connection. One additional scan adds the SSH environments. The App Store client lacks gateway discovery, so both apps need this fork.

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

## Enable the desktop gateway

Use Tailscale on both devices. The gateway uses HTTP inside the encrypted tailnet. Keep the two devices on the same trusted tailnet and allow the phone to reach TCP port 47338 on the desktop. Do not expose that port publicly. The gateway checks the two addresses are in the shared IPv4 range, which does not by itself verify a Tailscale connection.

On the desktop, use Node 24 and the repository root. Replace the example phone address with the iPhone's Tailscale IPv4 address.

```sh
node --experimental-transform-types scripts/desktop-gateway.mjs \
  "$HOME/.t3-iphone-gateway.json" "$(tailscale ip -4)" 100.64.1.2
```

Keep this terminal open for the QR code. The command creates a private configuration file and refuses to overwrite it. Treat the QR code and file as credentials. A holder on the allowed phone can request standard T3 access, including command execution, on every active SSH environment, including later additions.

Start the desktop build from this branch with the configuration path in its environment. Fully quit any previous instance first. For a source checkout with [desktop build prerequisites](../operations/00_development.md#linux-appimage-prerequisites), run these commands in a second terminal at the repository root.

```sh
pnpm exec vp run build:desktop:bundle
T3_DESKTOP_GATEWAY_CONFIG="$HOME/.t3-iphone-gateway.json" pnpm exec vp run start:desktop
```

1. Wait for the desktop's SSH environments to connect.
2. In the fork's iPhone app, open **Settings → Environments → Add environment** and scan the QR code. Allow local network access and connect.
3. Check that the expected hosts appear. Open a thread on two different SSH hosts to confirm routing.

The desktop must stay running. Each SSH host issues the phone its own session. The desktop keeps its SSH keys and session tokens. Discovery runs again on client startup and network recovery while at least one gateway route is enabled. Existing independent connections are preserved. An unavailable host can be skipped even if pairing succeeds for others. Reopen the app to discover it after it connects. Scanning again explicitly pairs the gateway routes again and can issue new sessions.

This gateway covers active desktop SSH forwards. It does not mirror direct, T3 Connect, or container connections. Removing a forward stops new connections through it. Saved entries can remain visible offline. For a lost phone, stop the gateway, remove the device from the tailnet and revoke the phone's sessions under **Sharing & access** on each remote. Restarting desktop without the configuration variable disables the listener. Rotating the QR code alone does not revoke existing sessions.
