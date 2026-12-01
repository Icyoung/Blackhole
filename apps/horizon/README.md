# Horizon

The Horizon Rust daemon in `daemon/src/` manages terminals, sessions, pairing and WireGuard. The desktop application keeps its host controls in `ui/` and Tauri commands and macOS integration in `native/`. Build it with `npm run horizon` from the repository root. The terminal primitives are shared with Voyager in [the terminal package](../../packages/terminal/).

This runs as a standalone daemon/headless server:
- **LAN mode:** serves `ws://<bind>:<port>/ws`
- **Wormhole mode:** connects to a Wormhole relay when `WORMHOLE_URL` is set

## Run

```bash
cd apps/horizon/daemon
cargo run --locked --bin horizon-daemon -- --bind 0.0.0.0 --port 9527
```

## PID file / lifecycle

The daemon writes a pid file to:

- `~/.blackhole/horizon/daemon.pid`

The Horizon app can reuse an existing daemon. Its maintenance settings can restart a daemon started by Horizon.

The daemon is single-instance: if the pidfile points to a running process, a second start will exit.

## Windows notes

On Windows, the daemon uses ConPTY (Windows 10+). If you don’t pass `--shell`, it defaults to `COMSPEC` (usually `cmd.exe`).

### Wormhole mode

```bash
cd apps/horizon/daemon
WORMHOLE_URL=ws://your-wormhole-host:6666/ws \
WORMHOLE_TOKEN=your-secret-token \
cargo run --locked --bin horizon-daemon -- --dev-mode
```

## HTTP endpoints

- `GET /health`
- `GET /status`
- `POST /shutdown` (loopback-only)
