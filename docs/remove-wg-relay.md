# Remove WG Relay Transport

> Date: 2026-03-23
> Updated: 2026-08-25
> Status: **datapath removed; stub retained**
> Author: refiner (ui-polish group)

Do **not** reimplement WG-over-WebSocket / DERP. Punch failure stays on the
Wormhole/LAN control WebSocket. See `docs/wg-direct-roadmap.md` and decision
2276 / design `0b0fc273`.

## Current status

The WG-over-WebSocket data plane is gone. Live remote path:

```
WebSocket relay (control + fallback PTY) → WG direct UDP + in-tunnel app WS
```

- Hole-punching may run while WebSocket already carries PTY.
- On success: handoff to `ws://10.13.37.1:<lanPort>/ws` (default 9527) and
  show Direct only if `host_info.vpnPeer==true` on that socket.
- On failure: stay on WebSocket relay (already working).

Wormhole still exposes `GET /wg-relay` as a **stub** (`200 OK`, body
`"wg-relay stub"`). Old clients probing it must not 404. Leave the stub
until a dedicated cleanup PR. Do not put packets on it.

The sections below describe the design rationale and current source locations.

## Background

Historical remote connection upgrade path:

```
WebSocket relay → WG relay → WG direct
```

**WG relay** encapsulated WireGuard packets inside a WebSocket and forwarded
them through the Wormhole server. That created:

- **Double encryption**: WSS (TLS) + WireGuard — redundant since we control the Wormhole server
- **Double encapsulation**: WG packet → WebSocket frame → TLS — higher overhead than plain WebSocket relay
- **Higher latency**: extra WG protocol stack processing on both ends
- **More code**: ~600 lines across 18 files for a transport layer that performs worse than WebSocket relay

The only justification was as a fallback when WG direct hole-punching times out. But WebSocket relay is already working at that point — there's no reason to switch to a slower WG-over-WebSocket path.

## Target state (achieved)

```
WebSocket relay → WG direct
```

- Hole-punching runs in background while WebSocket relay carries traffic
- On success: seamless handoff to WG direct (UDP)
- On failure: stay on WebSocket relay (already working, good enough)

Handoff host is **`10.13.37.1`**, never the physical NIC. App port is
Horizon `lanPort` (9527). Public WG dest is STUN/UPnP, not the Wormhole WS
address.

## Current source locations

| Component | Location |
| --- | --- |
| Voyager transport handoff | `apps/voyager/ui/wireguard.js` |
| iOS tunnel extension | `apps/voyager/native/ios/VoyagerTunnel/` |
| iOS runtime replay | `apps/voyager/native/tools/run_ios_tunnel_runtime_replay.sh` |
| Horizon daemon | `apps/horizon/daemon/src/` |
| Wormhole compatibility stub | `services/wormhole/src/main.rs` |

## Hole-punch timeout strategy

```
┌─────────────────────────────────────────────┐
│  WebSocket relay (already connected)        │
│                                             │
│  Background: WG hole-punch attempting...    │
│  ├─ Candidate 0 (timeout: 12s)              │
│  ├─ Candidate 1 (timeout: 12s)              │
│  └─ ... up to N available candidates        │
│                                             │
│  On punch success (any candidate):          │
│  └─ Handoff PTY to ws://10.13.37.1:lanPort  │
│     UI Direct only if host_info.vpnPeer     │
│                                             │
│  On all candidates exhausted:               │
│  └─ Stay on WebSocket relay (no degradation)│
└─────────────────────────────────────────────┘
```

No intermediate WG relay state. The user either gets WG direct (best) or stays on WebSocket relay (good enough). No confusing third state.

## VPN & WebSocket coexistence

VPN uses **split tunnel** — only `includedRoutes` (VPN subnet + internal routes) go through the tunnel. Wormhole WebSocket connections target public addresses and are **not affected** by VPN establishment:

- Routing: public traffic stays on default interface
- DNS: only `dnsMatchDomains` (if configured) go through tunnel DNS
- No reconnect storm when VPN activates

## Estimated impact

- **States eliminated**: 1 transport state (`wireguardRelay`), 1 tunnel action (`.activateRelay`)
- **Wormhole `/wg-relay`**: stub retained (not a live datapath)
- **Simplified mental model**: 2 remote modes instead of 3
- **Performance**: no regression (removing a slower path)
