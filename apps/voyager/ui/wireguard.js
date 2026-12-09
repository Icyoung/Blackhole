export class WireGuard {
  #attempt;
  #timer;
  #port;
  #profile;

  constructor({invoke, connection}) {
    this.invoke = invoke;
    this.connection = connection;
  }

  stop() {
    clearTimeout(this.#timer);
    const inProgress = this.#attempt !== undefined;
    this.#attempt = undefined;
    this.#profile = undefined;
    this.connection.closeWireGuard();
    if (inProgress) this.invoke('voyager_vpn_stop').catch(() => {});
  }

  async prepare(profile) {
    if (this.#attempt?.config && this.#profile
      && new URL(this.#profile.address).href === new URL(profile.address).href
      && this.#profile.code === profile.code && this.#profile.deviceKey === profile.deviceKey) {
      const previous = this.#attempt;
      const current = await this.invoke('voyager_vpn_status').catch(() => null);
      if (this.#attempt !== previous) return;
      if (current?.directSessionReady && await this.connection.useWireGuard(previous.config)) return;
    }
    this.stop();
    const attempt = {started: false, endpoint: {}};
    this.#attempt = attempt;
    this.#profile = profile;
    try {
      const {publicKey, localPort, candidates} = await this.invoke('voyager_vpn_prepare');
      if (this.#attempt !== attempt) return;
      this.#port = localPort;
      attempt.publicKey = publicKey;
      attempt.candidates = candidates;
      this.#sendProbe();
      this.#timer = setTimeout(() => this.#retryProbe(attempt, 2), 4500);
    } catch {
      if (this.#attempt === attempt) this.stop();
    }
  }

  #signal() {
    return {
      wgPublicKey: this.#attempt.publicKey,
      wgUdpPort: this.#port,
      deviceKey: this.#profile.deviceKey,
      voyagerCandidates: this.#attempt.candidates,
      supportsCandidateSet: true,
    };
  }

  #sendProbe() {
    this.connection.command(this.#profile.mode === 'relay' ? 'endpoint_probe_request' : 'peer_endpoint', this.#signal());
  }

  #retryProbe(attempt, retries) {
    if (this.#attempt !== attempt || attempt.started) return;
    if (retries <= 0) {
      this.stop();
      return;
    }
    this.#sendProbe();
    this.#timer = setTimeout(() => this.#retryProbe(attempt, retries - 1), 4500);
  }

  async receive(message) {
    const attempt = this.#attempt;
    if (!attempt?.publicKey || attempt.started) return;
    if (message.type === 'endpoint_info' || message.type === 'endpoint_probe_response') {
      attempt.endpoint = message;
      this.connection.command('direct_candidates_update', this.#signal());
      return;
    }
    if (message.type !== 'vpn_config') return;
    if (message.wgClientPublicKey && message.wgClientPublicKey !== attempt.publicKey) return;
    const endpoint = {...attempt.endpoint, ...withoutNulls(message)};
    const config = this.#settings(endpoint);
    if (!config) return;
    attempt.started = true;
    attempt.config = config;
    clearTimeout(this.#timer);
    try {
      await this.invoke('voyager_vpn_start', {config});
      if (this.#attempt === attempt) await this.#verify(attempt, config, 36);
    } catch {
      if (this.#attempt === attempt) this.stop();
    }
  }

  #settings(endpoint) {
    const ipv4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
    const candidates = (Array.isArray(endpoint.horizonCandidates) ? endpoint.horizonCandidates : [])
      .filter(candidate => typeof candidate?.addr === 'string' && Number.isInteger(candidate.port))
      .slice(0, 32)
      .map(({addr, port, scope, priority, source}) => ({
        addr, port,
        scope: typeof scope === 'string' ? scope : 'legacy',
        priority: Number.isSafeInteger(priority) ? priority : 0,
        source: typeof source === 'string' ? source : 'vpn_config',
      }));
    const serverIp = endpoint.serverIp;
    const clientIp = endpoint.clientIp;
    const lanHost = new URL(this.#profile.address).hostname.replace(/^\[|\]$/g, '');
    const serverAddr = endpoint.horizonAddr?.trim() || candidates[0]?.addr
      || (this.#profile.mode === 'lan' ? lanHost : '');
    if (!ipv4.test(serverIp) || !ipv4.test(clientIp) || !serverAddr || !endpoint.wgPublicKey) return;
    return {
      localPort: this.#port,
      serverIp,
      clientIp,
      serverAddr,
      lanPort: endpoint.lanPort ?? 9527,
      serverPort: endpoint.wgUdpPort ?? 51820,
      peerPublicKey: endpoint.wgPublicKey,
      directCandidates: candidates,
      netcheckHost: endpoint.netcheckHost ?? null,
      netcheckPort: endpoint.netcheckPort ?? null,
      netcheckAltPort: endpoint.netcheckAltPort ?? null,
      subnet: endpoint.subnet ?? null,
      dns: Array.isArray(endpoint.dns) ? endpoint.dns : [serverIp],
      internalRoutes: Array.isArray(endpoint.internalRoutes) ? endpoint.internalRoutes : [],
      mtu: endpoint.mtu ?? null,
    };
  }

  async #verify(attempt, config, retries) {
    if (this.#attempt !== attempt || !this.connection.connected) return;
    try {
      const status = await this.invoke('voyager_vpn_status');
      if (this.#attempt !== attempt) return;
      if (!retries || status.status === 'error' || status.status === 'disconnected') {
        this.stop();
        return;
      }
      if (status.directSessionReady === true && await this.connection.useWireGuard(config)) return;
      if (this.#attempt !== attempt) return;
      this.#timer = setTimeout(() => this.#verify(attempt, config, retries - 1), 800);
    } catch {
      if (this.#attempt === attempt) this.stop();
    }
  }
}

function withoutNulls(input) {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== null));
}
