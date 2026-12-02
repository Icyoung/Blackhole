# Blackhole

A cross-platform remote terminal system for secure shell access across devices.

## Architecture

```
┌─────────────┐         ┌─────────────┐         ┌─────────────────────┐
│   Voyager   │◄───────►│  Wormhole   │◄───────►│       Horizon       │
│  (Client)   │   WS    │   (Relay)   │   WS    │       (Host)        │
└─────────────┘         └─────────────┘         └─────────────────────┘
     iOS                     Rust                        macOS
    macOS                   Server                       Linux
   Android                                              Windows
     Web
   Windows
    Linux
```

## Components

### Horizon (Host Terminal Server)

The host application that runs on the machine you want to access remotely. Provides PTY (pseudo-terminal) functionality with native platform support. Also integrates Voyager client functionality for connecting to other Horizon hosts.

**Platforms:** macOS, Linux, Windows

**Features:**
- Native PTY implementation per platform
- LAN mode (direct WebSocket connection)
- Wormhole mode (NAT traversal via relay)
- Relay-issued session IDs for pairing
- Device pairing with approval workflow
- Built-in Voyager client for remote access to other hosts
- Terminal groups for session organization

### Voyager (Remote Terminal Client)

The client application for connecting to Horizon hosts from any device.

**Platforms:** iOS, macOS, Android, Web, Windows, Linux

**Features:**
- Full terminal emulation (xterm)
- Multi-session support with terminal groups
- LAN and Wormhole connection modes
- HHKB-style virtual keyboard for mobile
- Long-press selection with automatic copy and horizontal session swipes on touch devices
- Keyboard shortcuts (Ctrl, Alt, Meta)

### Wormhole (Relay Server)

A Rust-based relay server that enables connections between Voyager and Horizon when they're not on the same network.

**Tech Stack:** Rust, Axum, Tokio

**Features:**
- WebSocket relay with binary protocol support
- Relay-issued session IDs
- Session-scoped connection credentials
- Device pairing workflow support
- Admin API for session management
- Docker deployment ready

### Tunnel (WireGuard Library)

Shared Rust crate used by the in-progress VPN/WireGuard transport work.

**Roles:**
- Host-side WireGuard server logic for `horizon`
- C FFI surface consumed by Voyager packet tunnel targets on Apple platforms

Source lives in `packages/tunnel/`. Generated artifacts under `packages/tunnel/target/`
are build output and should not be committed.

## Repository Layout

- `apps/horizon/` contains the desktop host and headless daemon.
- `apps/voyager/` contains client-specific features, native code and Web packaging.
- `apps/shell/` builds both products from one Vite and Tauri project.
- `packages/terminal/` contains the shared UI, workspace, and transport.
- `packages/tunnel/` contains the WireGuard library and FFI.
- `services/wormhole/` contains the relay and its self-hosted build.

## Quick Start

### 1. Build Horizon (Host)

```bash
npm ci
npm run horizon
```

On macOS, add `-- --installer` to produce a DMG. Closing the Horizon window
keeps it in the system tray. The tray's Quit action exits the desktop app.
The daemon keeps running so that terminal sessions remain available.

### 2. Build Voyager (Client)

```bash
npm run voyager   # Desktop
npm run web       # Browser development
npm run android   # Android APK
npm run ios       # iOS archive and IPA
```

For iOS devices, provision the app and its packet-tunnel extension with the
existing App Group and Network Extension capabilities. See
[platform build and verification notes](docs/tauri-migration.md).

### 3. Run Wormhole (Relay) - Optional

```bash
cd services/wormhole
export WORMHOLE_MANAGED_KEY=$(openssl rand -hex 32)
cargo run
```

### 4. Run Horizon (Headless, no GUI) - Optional

For servers without a desktop environment (e.g. Linux without GUI), you can run a headless host that speaks the same LAN WebSocket protocol:

```bash
cd apps/horizon/daemon
cargo run --locked --bin horizon-daemon -- --bind 0.0.0.0 --port 9527
```

Notes:
- The daemon is **single-instance** (uses `~/.blackhole/horizon/daemon.pid`).
- Windows uses **ConPTY** (Windows 10+). If you don’t pass `--shell`, it defaults to `COMSPEC` (usually `cmd.exe`).
- To stop the daemon locally, call `POST /shutdown` (loopback-only), e.g. `curl -X POST http://127.0.0.1:9527/shutdown`.

## Connection Modes

### LAN Mode (Direct)

1. Start Horizon on host machine
2. Note the displayed IP address and port
3. Open Voyager and enter the host address
4. Connect directly over local network

### Wormhole Mode (NAT Traversal)

For the official relay, copy the session ID from Horizon, enter it in Voyager,
and approve the device in Horizon. The apps use the official address and manage
their connection credentials automatically.

For a self-hosted relay, set a persistent `WORMHOLE_MANAGED_KEY` on the server
and configure its WebSocket address in both apps. Pair using the same Session ID
and Horizon approval flow. Keep the signing key across restarts so saved
credentials stay valid.

## License

Blackhole is dual-licensed:

- **[GPL-3.0](LICENSE)** for open source use, modification, and redistribution.
- **[Commercial License](COMMERCIAL.md)** for proprietary use, including:
  - App Store / Google Play distribution
  - Closed-source deployments
  - Commercial SaaS offerings

If you intend to use Blackhole for commercial purposes without
releasing your source code under GPL-3.0, you must obtain a
commercial license.

Contact: dev@blackhole-ai.com
