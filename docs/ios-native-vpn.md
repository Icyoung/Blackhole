# Native VPN (iOS, Android, macOS)

Voyager's VPN switch controls WireGuard in the Tauri client. iOS uses the
`VoyagerTunnel` Network Extension, Android uses `VpnService`, and macOS uses
the Swift VPN bridge with `voyager-vpn-helper`.

- The iOS app and extension are configured in `apps/shell/src-tauri/gen/apple/project.yml`.
- `apps/voyager/native/ios/VoyagerVpnPlugin.swift` exposes the native runtime to Tauri.
- The packet tunnel under `apps/voyager/native/ios/VoyagerTunnel/` links against the Rust
  tunnel library.
- `apps/shell/src-tauri/gen/android/app/` packages the Android service and JNI
  runtime from `apps/voyager/native/android/vpn/`.

## Three-plane handoff

Control WS stays up. After a real WG handshake, the app WebSocket for PTY is
**only** `ws://10.13.37.1:<lanPort>/ws` (default `lanPort` 9527), never the
physical NIC.

UI **Direct** is allowed only after `host_info.vpnPeer==true` on that
in-tunnel socket. If punch fails, stay on the control WebSocket.

Public WG UDP dest comes from candidate exchange / netcheck (UDP **6666**)
and/or UPnP — not Wormhole's WebSocket IP:51820, and never port 443.

`/wg-relay` is a stub. Do not send WG packets over WebSocket.

See `docs/wg-direct-roadmap.md` and `docs/architecture.md`.

## Required Apple capabilities (iOS NE)

The following must exist in the Apple Developer portal and in your signing
profile/certificate setup:

- App ID: `dev.icyou.blackhole.voyager`
- Packet Tunnel extension ID: `dev.icyou.blackhole.voyager.tunnel`
- App Group: `group.dev.icyou.blackhole.voyager`
- Network Extension capability: `packet-tunnel-provider`

The repo already points Xcode at these identifiers via:

- `apps/shell/src-tauri/gen/apple/blackhole-shell_iOS/blackhole-shell_iOS.entitlements`
- `apps/voyager/native/ios/VoyagerTunnel/VoyagerTunnel.entitlements`

## Local validation

```bash
npm ci
npm run ios -- --debug --no-sign --archive-only --target aarch64-sim
```

For a signed device build, run `npm run ios` with the
provisioning profiles configured in Xcode.

## Runtime notes

- Voyager asks Wormhole for `endpoint_info`, then punches Horizon's
  **UDP candidates** (LAN, netcheck-observed, UPnP). `vpn_config.serverIp`
  (`10.13.37.1`) is the in-tunnel **app WS** host, not the public WG
  endpoint.
- `vpn_config` carries tunnel addresses, DNS, MTU, routes, and `lanPort`.
- Native `connected` means a WireGuard **handshake**, not "UDP socket
  exists."
- The packet tunnel writes structured status to the shared App Group
  container so Voyager can show `connecting`, `connected`, `disconnecting`,
  and `error`.
- Split tunnel: only `10.13.37.0/24` (+ optional `internalRoutes`).

## Remaining manual step

A signed real-device run with the matching App Group and Network Extension
capability is still required to treat the iOS NE path as runtime-certified.
Until that is done, treat it as build-validated.
