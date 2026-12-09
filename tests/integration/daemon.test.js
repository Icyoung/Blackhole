import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, mkdtemp, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Frame, frame, readFrame, resize} from '../../packages/terminal/transport/protocol.js';
import {connectionUrl, TerminalConnection} from '../../packages/terminal/transport/connection.js';

const binary = process.env.HORIZON_DAEMON_BINARY;
const relayBinary = process.env.WORMHOLE_BINARY;
const text = new TextDecoder();
const encoder = new TextEncoder();

async function freePort() {
  const socket = createServer();
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', resolve);
  });
  const {port} = socket.address();
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return port;
}

async function retry(fn, description, milliseconds = 5500) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch { /* service still starting */ }
    await delay(40);
  }
  throw new Error('Timed out waiting for ' + description);
}

function service(t, executable, args, env) {
  const child = spawn(executable, args, {env, stdio: ['ignore', 'pipe', 'pipe']});
  const exited = once(child, 'exit');
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { log = (log + data).slice(-12000); });
  t.after(async () => {
    if (t.signal.aborted) t.diagnostic(log);
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    if (!await Promise.race([exited.then(() => true), delay(2200, false, {ref: false})])) {
      child.kill('SIGKILL');
      await exited;
    }
  });
  return {child, exited};
}

async function sandbox(t) {
  const home = await mkdtemp(join(tmpdir(), 'blackhole-terminal-test-'));
  const env = {...process.env, HOME: home, USERPROFILE: home};
  delete env.WORMHOLE_URL;
  delete env.WORMHOLE_TOKEN;
  delete env.WORMHOLE_ADMIN_TOKEN;
  delete env.WORMHOLE_MANAGED_KEY;
  delete env.BLACKHOLE_DEV;
  delete env.HORIZON_VPN_HELPER_SOCKET;
  t.after(() => rm(home, {recursive: true, force: true}));
  return env;
}

async function endpoint(t, env, port) {
  const {child, exited} = service(t, binary, ['--bind', '127.0.0.1', '--port', String(port), '--host-name', 'Migration fixture'], env);
  const http = 'http://127.0.0.1:' + port;
  await retry(async () => (await fetch(http + '/health')).ok, 'test Horizon daemon');
  return {http, ws: 'ws://127.0.0.1:' + port + '/ws', process: exited, child};
}

function wire(t, url, protocol) {
  const socket = new WebSocket(url, protocol);
  const queue = [];
  socket.binaryType = 'arraybuffer';
  socket.onmessage = ({data}) => queue.push(typeof data === 'string' ? JSON.parse(data) : readFrame(data));
  t.after(() => socket.close());
  function command(type, values = {}) {
    socket.send(JSON.stringify({v: 1, type, ...values}));
  }
  async function next(filter, description) {
    return retry(() => {
      const index = queue.findIndex(msg => msg && filter(msg));
      return index >= 0 ? queue.splice(index, 1)[0] : null;
    }, description);
  }
  async function snapshot(id, offset) {
    const requestId = randomBytes(16).toString('hex');
    command('sync', {sessionId: id, streamRequestId: requestId, offset});
    return next(message => message.type === Frame.snapshot && message.requestId === requestId, 'raw terminal snapshot');
  }
  return {socket, command, next, snapshot};
}

test('restored macOS zsh starts at the saved PTY dimensions', {skip: !binary || process.platform !== 'darwin'}, async t => {
  const env = await sandbox(t);
  env.SHELL = '/bin/zsh';
  env.ZDOTDIR = env.HOME;
  const sessionId = 'RESTORE01';
  const dataDir = join(env.HOME, '.blackhole', 'horizon');
  const sessionDir = join(dataDir, 'sessions', sessionId);
  await mkdir(sessionDir, {recursive: true});
  await writeFile(join(dataDir, 'session_catalog.json'), JSON.stringify({
    version: 1,
    sessions: [{id: sessionId, cwd: env.HOME, rows: 31, cols: 53}],
  }));
  await writeFile(join(sessionDir, 'history'), 'existing output 100%\r\n');
  await writeFile(join(env.HOME, '.zshrc'), "printf 'initial PTY size: '; stty size\n");
  const {ws} = await endpoint(t, env, await freePort());
  const lan = wire(t, ws);
  const list = await lan.next(msg => msg.type === 'session_list', 'restored session catalog');
  assert(list.sessions.includes(sessionId));
  const output = await retry(async () => {
    const history = text.decode((await lan.snapshot(sessionId)).bytes);
    return /initial PTY size: \d+ \d+/.test(history) && history;
  }, 'initial zsh output');
  assert.match(output, /initial PTY size: 31 53/);
  assert.match(output, /existing output 100%/);
});

test('real Horizon daemon supports old clients, PTY size, raw history and reconnect', {skip: !binary}, async t => {
  const env = await sandbox(t);
  const {ws} = await endpoint(t, env, await freePort());
  const lan = wire(t, ws);
  const list = await lan.next(msg => msg.type === 'session_list', 'session catalog');
  assert.equal(list.terminalStream, 2);
  assert.equal(list.sessions.length, 1);
  const [original] = list.sessions;

  const legacy = wire(t, ws);
  await legacy.next(msg => msg.type === 'session_list', 'legacy session catalog');
  legacy.command('sync', {sessionId: original});
  const legacySnapshot = await legacy.next(msg => msg.type === 'session_sync', 'legacy session history');
  assert.equal(typeof legacySnapshot.content, 'string');

  lan.command('group_create', {name: 'Migration test'});
  const {sessionId} = await lan.next(msg => msg.type === 'session_created', 'test session');
  const groups = await lan.next(msg => msg.type === 'group_sync' && msg.groups.some(g => g.name === 'Migration test'), 'group sync');
  assert(groups.groups.some(group => group.sessionIds.includes(sessionId)));
  lan.command('session_rename', {sessionId, name: 'Fixture · 中文'});
  await lan.next(msg => msg.type === 'group_sync' && msg.sessionNames[sessionId] === 'Fixture · 中文', 'session rename');

  const initial = await lan.snapshot(sessionId);
  lan.socket.send(frame(Frame.resize, sessionId, resize(37, 91)));
  lan.socket.send(frame(Frame.stdin, sessionId, encoder.encode("printf 'start:%s:end\\n' '中文'; stty size\r")));
  await lan.next(msg => msg.type === Frame.offsetStdout && msg.id === sessionId && text.decode(msg.bytes).includes('37 91'), 'PTY resize');
  const history = await lan.snapshot(sessionId, initial.offset + initial.bytes.length);
  assert.match(text.decode(history.bytes), /start:中文:end/);
  assert.match(text.decode(history.bytes), /37 91/);
  const nextOffset = history.offset + history.bytes.length;
  lan.socket.send(frame(Frame.stdin, sessionId, encoder.encode(
    "printf '%s%s' 'PTY_STREAM_' 'BEGIN'; yes X | tr -d '\\n' | head -c 131072; printf '%s%s\\n' 'PTY_STREAM_' 'END'\r"
  )));
  let burst = '';
  while (!burst.includes('PTY_STREAM_END')) {
    const output = await lan.next(msg => msg.type === Frame.offsetStdout && msg.id === sessionId, 'PTY output burst');
    burst += text.decode(output.bytes);
  }
  assert.equal(burst.match(/PTY_STREAM_BEGIN(X+)PTY_STREAM_END/)?.[1].length, 131072);
  lan.socket.close();

  const resumed = wire(t, ws);
  const afterReconnect = await resumed.next(msg => msg.type === 'session_list', 'reconnected session catalog');
  assert(afterReconnect.sessions.includes(sessionId));
  const delta = await resumed.snapshot(sessionId, nextOffset);
  assert.equal(delta.offset, nextOffset);
  assert.equal(delta.reset, false);
  assert.doesNotMatch(text.decode(delta.bytes), /start:中文:end/);
  resumed.command('close', {sessionId});
  await resumed.next(msg => msg.type === 'session_closed' && msg.sessionId === sessionId, 'session closed');
  resumed.socket.close();
  legacy.socket.close();
});

test('a daemon launcher preference does not disable color in Unix PTYs', {
  skip: !binary || process.platform === 'win32',
}, async t => {
  const env = {...await sandbox(t), NO_COLOR: '1', TERM: 'dumb', SHELL: '/bin/sh'};
  const {ws} = await endpoint(t, env, await freePort());
  const lan = wire(t, ws);
  const {sessions: [sessionId]} = await lan.next(msg => msg.type === 'session_list', 'session catalog');
  await lan.snapshot(sessionId);
  lan.socket.send(frame(Frame.stdin, sessionId, encoder.encode(
    "printf 'workspace-color:%s:%s:%s\\n' \"$TERM\" \"$COLORTERM\" \"\${NO_COLOR-unset}\"; " +
    "printf '\\033[38;2;215;119;87mcolor-probe\\033[0m\\n'; " +
    "NO_COLOR=1 /bin/sh -c 'printf \"explicit-color:%s\\n\" \"$NO_COLOR\"'\r",
  )));
  let output = '';
  while (!output.includes('explicit-color:1')) {
    const message = await lan.next(msg => msg.type === Frame.offsetStdout && msg.id === sessionId, 'terminal color environment');
    output += text.decode(message.bytes);
  }
  assert.match(output, /workspace-color:xterm-256color:truecolor:unset/);
  assert(output.includes('\x1b[38;2;215;119;87mcolor-probe\x1b[0m'));
  assert.match(output, /explicit-color:1/);
});

test('Voyager browses authorized Horizon folders and starts a group in the selected subfolder', {skip: !binary || process.platform === 'win32'}, async t => {
  const env = await sandbox(t);
  env.SHELL = '/bin/sh';
  const root = join(env.HOME, 'Projects');
  const outside = join(env.HOME, 'Private');
  const child = join(root, '中文 Workspace');
  const data = join(env.HOME, '.blackhole', 'horizon');
  const bookmarks = join(data, 'folder_bookmarks.json');
  await Promise.all([mkdir(child, {recursive: true}), mkdir(outside), mkdir(data, {recursive: true})]);
  await Promise.all([symlink(outside, join(root, 'Link')), writeFile(join(root, 'README.txt'), '')]);
  const {ws} = await endpoint(t, env, await freePort());
  const lan = wire(t, ws);
  await lan.next(msg => msg.type === 'session_list', 'session catalog');

  async function request(type, fields, response) {
    const requestId = randomBytes(16).toString('hex');
    lan.command(type, {requestId, ...fields});
    const message = await lan.next(msg => msg.requestId === requestId, response);
    assert.equal(message.type, response);
    return message;
  }

  assert.deepEqual((await request('folder_tree', {}, 'folder_tree')).entries, []);
  await writeFile(bookmarks, JSON.stringify({version: 1, bookmarks: [{path: root}]}));
  assert.deepEqual((await request('folder_tree', {}, 'folder_tree')).entries, [{name: 'Projects', root}]);
  assert.deepEqual((await request('folder_tree', {folder: {root, path: []}}, 'folder_tree')).entries, [{name: '中文 Workspace'}]);
  for (const folder of [
    {root: outside, path: []},
    {root, path: ['..', 'Private']},
    {root, path: ['Link']},
    {root, path: ['README.txt']},
  ]) {
    assert((await request('folder_tree', {folder}, 'folder_tree')).error);
    assert.equal((await request('group_create', {name: 'Rejected', folder}, 'group_error')).code, 'invalid_folder');
  }

  const folder = {root, path: ['中文 Workspace']};
  const {sessionId} = await request('group_create', {name: 'Workspace', folder}, 'session_created');
  const {groups} = await lan.next(msg => msg.type === 'group_sync' &&
    msg.groups.some(group => group.name === 'Workspace'), 'created group');
  const group = groups.find(group => group.name === 'Workspace');
  assert.deepEqual(group.sessionIds, [sessionId]);
  assert.equal(group.folder, undefined);
  const expected = await realpath(child);
  await lan.snapshot(sessionId);
  lan.socket.send(frame(Frame.stdin, sessionId, encoder.encode("printf 'directory=<%s>\\n' \"$(pwd -P)\"\r")));
  const decoder = new TextDecoder();
  let output = '';
  while (!output.includes('directory=<' + expected + '>')) {
    const message = await lan.next(msg => msg.type === Frame.offsetStdout && msg.id === sessionId, 'selected working directory');
    output += decoder.decode(message.bytes, {stream: true});
  }

  await rm(bookmarks);
  assert.equal((await request('group_create', {name: 'Revoked', folder}, 'group_error')).code, 'invalid_folder');
});

test('self-hosted Wormhole approves, forwards, and restores the workspace after a lost host connection', {skip: !binary || !relayBinary}, async t => {
  const relayPort = await freePort();
  const relayEnv = await sandbox(t);
  service(t, relayBinary, [], {
    ...relayEnv, PORT: String(relayPort), WORMHOLE_MANAGED_KEY: randomBytes(32).toString('hex'),
    WORMHOLE_NETCHECK_HOST: '127.0.0.1',
  });
  const relay = 'ws://127.0.0.1:' + relayPort + '/ws';
  await retry(async () => (await fetch('http://127.0.0.1:' + relayPort + '/health')).ok, 'local Wormhole relay');

  const env = await sandbox(t);
  const folderRoot = join(env.HOME, 'Relay Projects');
  const data = join(env.HOME, '.blackhole', 'horizon');
  await Promise.all([mkdir(folderRoot), mkdir(data, {recursive: true})]);
  await writeFile(join(data, 'folder_bookmarks.json'), JSON.stringify({bookmarks: [{path: folderRoot}]}));
  const {http, child} = await endpoint(t, {...env, WORMHOLE_URL: relay, WORMHOLE_NETCHECK_HOST: '127.0.0.1'}, await freePort());
  const code = await retry(async () => (await (await fetch(http + '/status')).json()).wormhole?.sessionId, 'Horizon relay registration');
  const profile = {mode: 'relay', address: relay, code, deviceName: 'Migration Voyager', deviceType: 'web'};
  const pending = () => retry(async () => (await (await fetch(http + '/pairing/pending')).json()).pending, 'pairing request');

  const reject = wire(t, connectionUrl(profile), 'blackhole-relay-v1');
  await once(reject.socket, 'open');
  reject.command('relay_auth');
  assert.equal((await pending()).deviceName, 'Migration Voyager');
  assert((await fetch(http + '/pairing/reject', {method: 'POST'})).ok);
  assert.equal((await reject.next(msg => msg.type === 'pairing_result', 'rejected device')).approved, false);
  reject.socket.close();

  const messages = [];
  const statuses = [];
  let paired;
  const voyager = new TerminalConnection({
    receive: value => messages.push(value),
    status: value => statuses.push(value),
    disconnected() {},
    paired: value => { paired = value; },
  });
  t.after(() => voyager.disconnect());
  voyager.connect(profile);
  const pairing = await pending();
  assert.equal(pairing.deviceName, 'Migration Voyager');
  const stale = await fetch(http + '/pairing/approve', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({remember: true, requestId: 'stale fixture'}),
  });
  assert.equal(stale.status, 409);
  assert((await fetch(http + '/pairing/approve', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({remember: true, requestId: pairing.requestId}),
  })).ok);
  const catalog = await retry(() => messages.find(msg => msg.type === 'session_list'), 'approved Voyager catalog');
  assert.equal(catalog.terminalStream, 2);
  assert.equal(catalog.hostName, 'Migration fixture');
  assert(catalog.groups.some(group => group.id === 'default'));
  assert(paired.deviceKey);
  voyager.command('folder_tree', {requestId: 'relay-folders'});
  const folders = await retry(() => messages.find(msg => msg.type === 'folder_tree' &&
    msg.requestId === 'relay-folders'), 'relayed folder tree');
  assert.deepEqual(folders.entries, [{name: 'Relay Projects', root: folderRoot}]);
  voyager.command('group_create', {
    requestId: 'relay-group', name: 'Relay Project', folder: {root: folderRoot, path: []},
  });
  const created = await retry(() => messages.find(msg => msg.type === 'session_created' &&
    msg.requestId === 'relay-group'), 'relayed group creation');
  await retry(() => messages.find(msg => msg.type === 'group_sync' && msg.groups.some(group =>
    group.name === 'Relay Project' && group.sessionIds.includes(created.sessionId))), 'relayed folder group');
  const [id] = catalog.sessions;
  const requestId = randomBytes(16).toString('hex');
  voyager.command('sync', {sessionId: id, streamRequestId: requestId});
  await retry(() => messages.find(msg => msg.type === Frame.snapshot && msg.requestId === requestId), 'relayed raw history');
  voyager.send(frame(Frame.stdin, id, encoder.encode("printf 'migrated-%s\\n' 'relay'\r")));
  await retry(() => messages.find(msg => msg.type === Frame.offsetStdout && text.decode(msg.bytes).includes('migrated-relay')), 'relayed PTY output');

  // No WireGuard server is running in this fixture. Endpoint discovery must
  // leave the existing relay connection available for terminal input.
  voyager.command('endpoint_probe_request', {
    wgPublicKey: randomBytes(32).toString('base64'),
    wgUdpPort: 51821,
    deviceKey: paired.deviceKey,
  });
  await retry(() => messages.some(msg => msg.type === 'endpoint_probe_response'), 'WireGuard endpoint probe');
  voyager.send(frame(Frame.stdin, id, encoder.encode("printf 'typing-%s\\n' 'during-p2p'\r")));
  await retry(() => messages.find(msg => msg.type === Frame.offsetStdout
    && text.decode(msg.bytes).includes('typing-during-p2p')), 'relayed PTY output during WireGuard negotiation', 2000);
  assert.equal(voyager.connected, true);

  const {deviceKey, relayCredential} = paired;
  assert(relayCredential);
  voyager.disconnect();
  messages.length = 0;
  voyager.connect({...profile, relayCredential});
  await retry(() => messages.find(msg => msg.type === 'session_list'), 'remembered pairing').catch(async error => {
    const devices = await (await fetch(http + '/paired-devices')).json();
    const request = await (await fetch(http + '/pairing/pending')).json();
    t.diagnostic(JSON.stringify({knownDevice: devices.devices.some(device => device.deviceKey === deviceKey), pending: request.pending?.deviceName, messages: messages.map(message => message.type)}));
    throw error;
  });
  assert.equal((await (await fetch(http + '/pairing/pending')).json()).pending, null);

  const observer = wire(t, connectionUrl(profile), 'blackhole-relay-v1');
  await once(observer.socket, 'open');
  observer.command('relay_auth', {credential: relayCredential});
  assert.equal((await observer.next(msg => msg.type === 'pairing_result', 'second Voyager approval')).approved, true);
  messages.length = 0;
  observer.command('list');
  const observerCatalog = await observer.next(msg => msg.type === 'session_list', 'second Voyager catalog');
  assert(observerCatalog.sessions.includes(created.sessionId));
  assert.equal(observerCatalog.relayReplyTo, undefined);

  const snapshot = await observer.snapshot(id);
  assert.match(text.decode(snapshot.bytes), /migrated-relay/);
  observer.command('sync', {sessionId: id});
  const legacySnapshot = await observer.next(msg => msg.type === 'session_sync', 'legacy relayed terminal history');
  assert.match(legacySnapshot.content, /migrated-relay/);
  assert.equal(legacySnapshot.relayReplyTo, undefined);

  observer.command('session_rename', {sessionId: created.sessionId, name: 'Shared title'});
  await retry(() => messages.find(msg => msg.type === 'group_sync' &&
    msg.sessionNames[created.sessionId] === 'Shared title'), 'shared title update');
  assert(!messages.some(msg => msg.type === 'session_list'), 'catalog replies only reach the requesting Voyager');
  assert(!messages.some(msg => msg.type === Frame.snapshot || msg.type === 'session_sync'),
    'terminal history only reaches the requesting Voyager');
  observer.socket.close();

  if (process.platform !== 'win32') {
    messages.length = 0;
    statuses.length = 0;
    // Pause only the fixture daemon. Its TCP connection stays open while
    // Wormhole waits for heartbeats; PTYs need not restart to recover.
    assert(child.kill('SIGSTOP'));
    try {
      await retry(() => statuses.some(status => status.startsWith('Horizon is offline')),
        'Wormhole retiring an unresponsive Horizon', 28000);
      assert.equal(voyager.connected, false);
    } finally {
      child.kill('SIGCONT');
    }
    const restored = await retry(() => messages.find(msg => msg.type === 'session_list'),
      'automatic Voyager reconnection and refreshed catalog', 16000);
    assert.equal(voyager.connected, true);
    assert(restored.sessions.includes(id));
    assert.equal(restored.sessionNames[created.sessionId], 'Shared title');
    const resumedRequest = randomBytes(16).toString('hex');
    voyager.command('sync', {sessionId: id, streamRequestId: resumedRequest});
    const resumed = await retry(() => messages.find(msg => msg.requestId === resumedRequest), 'reconnected terminal history');
    assert.match(text.decode(resumed.bytes), /migrated-relay/);
  }
});

test('managed relay registers Horizon, scopes Voyager grants and revokes remembered access', {
  skip: !binary || !relayBinary,
}, async t => {
  const relayPort = await freePort();
  const relayHttp = 'http://127.0.0.1:' + relayPort;
  const relay = 'ws://127.0.0.1:' + relayPort + '/ws';
  const legacy = 'test-legacy-token';
  const admin = 'test-admin-token';
  service(t, relayBinary, [], {
    ...await sandbox(t), PORT: String(relayPort), WORMHOLE_TOKEN: legacy,
    WORMHOLE_ADMIN_TOKEN: admin, WORMHOLE_MANAGED_KEY: randomBytes(32).toString('hex'),
  });
  await retry(async () => (await fetch(relayHttp + '/health')).ok, 'managed relay');
  assert.equal((await fetch(relayHttp + '/sessions?token=' + legacy)).status, 401);
  assert.equal((await fetch(relayHttp + '/sessions?token=' + admin)).status, 200);
  const oldClient = new WebSocket(relay + '?role=horizon&token=' + legacy);
  t.after(() => oldClient.close());
  await once(oldClient, 'error', {signal: AbortSignal.timeout(5000)});


  const env = {...await sandbox(t), WORMHOLE_URL: relay};
  let endpointInfo = await endpoint(t, env, await freePort());
  const registration = () => retry(async () => {
    const status = await (await fetch(endpointInfo.http + '/status')).json();
    return status.wormhole.connected && status.wormhole.sessionId;
  }, 'Horizon registration');
  const code = await registration();
  assert.match(code, /^BH-/);
  const claim = wire(t, relay + '?role=horizon&session=' + code, 'blackhole-relay-v1');
  await once(claim.socket, 'open');
  claim.command('relay_auth', {credential: 'invalid-host-grant'});
  const claimResult = await claim.next(msg => msg.type === 'error', 'managed host claim rejection');
  assert.equal(claimResult.code, 'invalid_relay_credential');

  const url = connectionUrl({mode: 'relay', address: relay, code, deviceType: 'web'});
  async function dial(credential, presentedKey) {
    const target = new URL(url);
    if (presentedKey) target.searchParams.set('device_key', presentedKey);
    const client = wire(t, target, 'blackhole-relay-v1');
    await once(client.socket, 'open');
    client.command('relay_auth', {credential});
    return client;
  }
  async function pending() {
    return retry(async () => (await (await fetch(endpointInfo.http + '/pairing/pending')).json()).pending, 'Horizon approval request');
  }
  async function approve() {
    const request = await pending();
    const response = await fetch(endpointInfo.http + '/pairing/approve', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({remember: true, requestId: request.requestId}),
    });
    assert(response.ok);
    return request;
  }
  const result = client => client.next(msg => msg.type === 'pairing_result', 'Voyager pairing result');

  const first = await dial();
  await approve();
  const initial = await result(first);
  assert.equal(initial.approved, true);
  assert(initial.assignedKey);
  assert(initial.relayCredential);
  assert.equal((await fetch(relayHttp + '/sessions?token=' + encodeURIComponent(initial.relayCredential))).status, 401);
  first.command('list');
  const catalog = await first.next(msg => msg.type === 'session_list', 'authorized terminal list');
  const [id] = catalog.sessions;
  await first.snapshot(id, 0);
  first.socket.send(frame(Frame.stdin, id, encoder.encode("printf 'managed-%s\\n' 'relay'\r")));
  await first.next(msg => msg.type === Frame.offsetStdout && text.decode(msg.bytes).includes('managed-relay'), 'managed relay PTY output');
  first.socket.close();

  assert((await fetch(endpointInfo.http + '/shutdown', {method: 'POST'})).ok);
  await endpointInfo.process;
  endpointInfo = await endpoint(t, env, await freePort());
  assert.equal(await registration(), code);
  const remembered = await dial(initial.relayCredential);
  assert.equal((await result(remembered)).assignedKey, initial.assignedKey);
  assert.equal((await (await fetch(endpointInfo.http + '/pairing/pending')).json()).pending, null);

  const impersonation = await dial(undefined, initial.assignedKey);
  assert.equal((await pending()).deviceKey, null);
  assert((await fetch(endpointInfo.http + '/pairing/reject', {method: 'POST'})).ok);
  assert.equal((await result(impersonation)).approved, false);

  assert((await fetch(endpointInfo.http + '/paired-devices/' + initial.assignedKey, {method: 'DELETE'})).ok);
  assert.equal((await result(remembered)).reason, 'revoked');
  const revoked = await dial(initial.relayCredential);
  assert.equal((await approve()).deviceKey, initial.assignedKey);
  assert.notEqual((await result(revoked)).assignedKey, initial.assignedKey);
});
