# Blackhole applications

| Path | Purpose |
| --- | --- |
| `horizon/ui/` and `horizon/native/` | Horizon host controls and desktop integration |
| `horizon/daemon/` | Headless Rust daemon, PTYs, pairing and session history |
| `voyager/ui/` and `voyager/native/` | Voyager client interface and platform implementations |
| `voyager/web/` | Voyager Web container |
| `shell/` | Shared Vite entry and Tauri platform packaging |
| [`../packages/terminal/`](../packages/terminal/) | Shared terminal UI, workspace and transport |

Run `npm ci` from the repository root, followed by `npm run horizon`, `npm run voyager`, `npm run web`, `npm run android`, or `npm run ios`.
