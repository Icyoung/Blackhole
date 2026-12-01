import {Frame, frame, readFrame} from './protocol.js';

export const DEFAULT_RELAY = 'wss://wormhole.blackhole-ai.com/ws';
const MANAGED_RELAY_PROTOCOL = 'blackhole-relay-v1';

export function isManagedRelay(address) {
  try {
    const url = new URL(address);
    return url.origin === new URL(DEFAULT_RELAY).origin && ['/', '/ws'].includes(url.pathname);
  } catch {
    return false;
  }
}

export function connectionUrl(profile) {
  const url = new URL(profile.address);
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Enter a WebSocket address beginning with ws:// or wss://');
  }
  if (url.search || url.hash) throw new Error('Use the address fields for connection credentials');
  if (url.pathname === '/') url.pathname = '/ws';
  if (profile.mode === 'relay') {
    if (!profile.code) throw new Error('Enter the Horizon session code');
    const managed = isManagedRelay(profile.address);
    if (managed && !profile.code.startsWith('BH-')) throw new Error('Enter the current Session ID from Horizon');
    url.searchParams.set('role', 'voyager');
    url.searchParams.set('session', profile.code);
    url.searchParams.set('device_name', profile.deviceName || 'Voyager');
    url.searchParams.set('device_type', profile.deviceType);
    url.searchParams.set('transport_id', 'wormhole-default');
    url.searchParams.set('path_id', 'wormhole_relay:default');
    if (!managed) {
      if (profile.token) url.searchParams.set('token', profile.token);
      if (profile.deviceKey) url.searchParams.set('device_key', profile.deviceKey);
    }
    if (profile.publicKey) url.searchParams.set('public_key', profile.publicKey);
  }
  return url;
}

export class TerminalConnection {
  #socket;
  #dataCandidate;
  #dataSocket;
  #lastDataMessage;
  #lastMessage;
  #profile;
  #retry;
  #heartbeat;
  #delay = 500;
  #authorized = false;

  constructor({receive, status, disconnected, paired, autoReconnect = false, authorized = () => {}, transportChanged = () => {}}) {
    Object.assign(this, {receive, status, disconnected, paired, autoReconnect, authorized, transportChanged});
  }

  get connected() {
    return this.#authorized && this.#socket?.readyState === WebSocket.OPEN;
  }

  connect(profile) {
    connectionUrl(profile);
    this.disconnect();
    this.#profile = profile;
    this.#delay = 500;
    this.#open();
  }

  disconnect() {
    clearTimeout(this.#retry);
    clearInterval(this.#heartbeat);
    const socket = this.#socket;
    this.#socket = undefined;
    this.#authorized = false;
    this.closeWireGuard(false);
    this.#profile = undefined;
    if (socket) socket.close();
    this.disconnected({temporary: false});
  }

  resume() {
    if (!this.#profile) return;
    if (!this.#socket) {
      clearTimeout(this.#retry);
      this.#open();
    } else if (this.connected && Date.now() - this.#lastMessage >= 20000) {
      this.#socket.close();
    }
  }

  command(type, fields = {}) {
    if (!this.connected) return;
    const route = type === 'sync' ? this.#dataSocket : undefined;
    (route ?? this.#socket).send(JSON.stringify({v: 1, type, ...fields}));
  }

  send(data) {
    if (this.connected) (this.#dataSocket ?? this.#socket).send(data);
  }

  closeWireGuard(fallback = true) {
    const socket = this.#dataSocket ?? this.#dataCandidate;
    const active = this.#dataSocket !== undefined;
    this.#dataSocket = undefined;
    this.#dataCandidate = undefined;
    if (socket?.readyState === WebSocket.OPEN && active) {
      socket.send(JSON.stringify({v: 1, type: 'data_plane', active: false, deviceKey: this.#profile?.deviceKey}));
    }
    socket?.close();
    if (active && fallback && this.connected) {
      this.#reportConnected();
      this.transportChanged(false);
    }
  }

  useWireGuard({serverIp, lanPort}) {
    if (!this.connected || this.#dataSocket || this.#dataCandidate) return Promise.resolve(false);
    let socket;
    try { socket = new WebSocket('ws://' + serverIp + ':' + lanPort + '/ws'); }
    catch { return Promise.resolve(false); }
    this.#dataCandidate = socket;
    socket.binaryType = 'arraybuffer';

    return new Promise(resolve => {
      const deadline = setTimeout(() => socket.close(), 3500);
      socket.onmessage = ({data}) => {
        if (this.#dataSocket === socket) {
          this.#lastDataMessage = Date.now();
          if (typeof data !== 'string') {
            const binary = readFrame(data);
            if (binary && binary.type !== Frame.pong) this.receive(binary);
          } else {
            try {
              const message = JSON.parse(data);
              if (message?.type === 'session_sync') this.receive(message);
            } catch { /* invalid data plane message */ }
          }
          return;
        }
        if (this.#dataCandidate !== socket || typeof data !== 'string') return;
        let message;
        try { message = JSON.parse(data); }
        catch { return; }
        if (message?.type !== 'host_info' || message.vpnPeer !== true || !this.connected) return;
        clearTimeout(deadline);
        this.#dataSocket = socket;
        this.#lastDataMessage = Date.now();
        this.#dataCandidate = undefined;
        socket.send(JSON.stringify({v: 1, type: 'data_plane', active: true, deviceKey: this.#profile.deviceKey}));
        this.status('Connected through WireGuard');
        this.transportChanged(true);
        resolve(true);
      };
      socket.onclose = () => {
        clearTimeout(deadline);
        if (this.#dataSocket === socket || this.#dataCandidate === socket) this.closeWireGuard();
        resolve(false);
      };
    });
  }

  #open() {
    const profile = this.#profile;
    if (!profile) return;
    this.status('Connecting…');
    const managed = profile.mode === 'relay' && isManagedRelay(profile.address);
    let socket;
    try {
      socket = managed
        ? new WebSocket(connectionUrl(profile), MANAGED_RELAY_PROTOCOL)
        : new WebSocket(connectionUrl(profile));
    } catch {
      this.status('Unable to open the WebSocket');
      return;
    }
    this.#socket = socket;
    socket.binaryType = 'arraybuffer';
    this.#lastMessage = Date.now();
    let pairingStarted = this.#lastMessage;
    socket.onopen = () => {
      if (this.#socket !== socket) return;
      pairingStarted = Date.now();
      if (managed) {
        if (socket.protocol !== MANAGED_RELAY_PROTOCOL) {
          this.disconnect();
          this.status('Wormhole refused the connection');
          return;
        }
        socket.send(JSON.stringify({v: 1, type: 'relay_auth', credential: profile.relayCredential}));
      }
      if (profile.mode === 'relay') this.status('Waiting for Horizon approval…');
      else this.#ready();
    };
    socket.onmessage = ({data}) => {
      if (this.#socket !== socket) return;
      this.#lastMessage = Date.now();
      if (typeof data !== 'string') {
        const message = readFrame(data);
        if (this.connected && !this.#dataSocket && message && message.type !== Frame.pong) this.receive(message);
        return;
      }
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (!message || (message.v !== undefined && message.v !== 1)) return;
      if (message.type === 'pairing_result' && profile.mode === 'relay') {
        if (message.approved !== true) {
          if (message.reason === 'horizon_offline' && (this.autoReconnect || (managed && profile.relayCredential))) {
            socket.close();
            return;
          }
          this.disconnect();
          this.status(message.reason === 'horizon_offline' ? 'Horizon is offline'
            : message.reason === 'revoked' ? 'Pairing revoked' : 'Pairing declined');
          return;
        }
        if (typeof message.assignedKey === 'string') profile.deviceKey = message.assignedKey;
        if (managed && typeof message.relayCredential === 'string') profile.relayCredential = message.relayCredential;
        this.paired(profile);
        this.#ready();
        this.command('list');
        this.command('group_list');
      } else if (this.connected) {
        if (!this.#dataSocket || message.type !== 'session_sync') this.receive(message);
      } else if (message.type === 'error') {
        this.disconnect();
        this.status('Wormhole refused the connection');
      }
    };
    socket.onclose = () => {
      if (this.#socket !== socket) return;
      this.#socket = undefined;
      clearInterval(this.#heartbeat);
      this.#authorized = false;
      this.closeWireGuard(false);
      this.disconnected({temporary: true});
      this.status('Disconnected · retrying…');
      this.#retry = setTimeout(() => this.#open(), this.#delay);
      this.#delay = Math.min(this.#delay * 2, 8000);
    };
    this.#heartbeat = setInterval(() => {
      const now = Date.now();
      if (this.#socket !== socket) return;
      if (this.connected && now - this.#lastMessage < 20000) {
        socket.send(frame(Frame.ping, ''));
        if (this.#dataSocket) {
          if (now - this.#lastDataMessage >= 15000) this.closeWireGuard();
          else if (this.#dataSocket.readyState === WebSocket.OPEN) this.#dataSocket.send(frame(Frame.ping, ''));
        }
      } else if ((!this.connected && now - pairingStarted > 45000) || this.connected) {
        socket.close();
      }
    }, 5000);
  }

  #ready() {
    this.#authorized = true;
    this.#delay = 500;
    this.#reportConnected();
    this.authorized(this.#profile);
  }

  #reportConnected() {
    this.status(this.#profile.mode === 'relay' ? 'Connected through Wormhole' : 'Connected');
  }
}
