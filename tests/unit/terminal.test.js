import assert from 'node:assert/strict';
import test from 'node:test';
import xterm from '@xterm/xterm';
import {Frame, frame, readFrame, resize} from '../../packages/terminal/transport/protocol.js';
import {TerminalReplay} from '../../packages/terminal/transport/replay.js';
import {clipboardShortcut, modifiedEnter, passWheelThrough, terminalInputDelta} from '../../packages/terminal/ui/input.js';
import {shouldPage, terminalCellRange} from '../../packages/terminal/ui/terminal-touch.js';
import {connectionUrl, DEFAULT_RELAY, TerminalConnection} from '../../packages/terminal/transport/connection.js';
import {pinyinCandidates} from '../../packages/terminal/ui/pinyin.js';
import {createTerminalWorkspace} from '../../packages/terminal/workspace/sessions.js';
import {WireGuard} from '../../apps/voyager/ui/wireguard.js';

const utf8 = new TextEncoder();
const requestId = '000102030405060708090a0b0c0d0e0f';

test('Voyager keeps Horizon candidate metadata in the native WireGuard request', async () => {
  const lan = {addr: '192.168.1.20', port: 51820, scope: 'lan', priority: 250, source: 'local_interface:en0'};
  const compact = {addr: '192.168.1.21', port: 51820};
  let nativeConfig;
  const wg = new WireGuard({
    connection: {connected: true, closeWireGuard() {}, command() {}, useWireGuard: () => true},
    async invoke(command, args) {
      if (command === 'voyager_vpn_prepare') return {publicKey: 'client-key', localPort: 25000};
      if (command === 'voyager_vpn_status') return {directSessionReady: true};
      if (command === 'voyager_vpn_start') nativeConfig = args.config;
    },
  });
  try {
    await wg.prepare({mode: 'lan', address: 'ws://192.168.1.20:9527'});
    await wg.receive({
      type: 'vpn_config', wgClientPublicKey: 'client-key', wgPublicKey: 'host-key',
      serverIp: '10.13.37.1', clientIp: '10.13.37.2', horizonCandidates: [lan, compact],
    });
    assert.deepEqual(nativeConfig?.directCandidates, [
      lan, {...compact, scope: 'legacy', priority: 0, source: 'vpn_config'},
    ]);
  } finally {
    wg.stop();
  }
});

function rawSnapshot(offset, content, reset = false) {
  const payload = new Uint8Array(25 + content.length);
  payload.set(Uint8Array.from({length: 16}, (_, i) => i));
  new DataView(payload.buffer).setBigUint64(16, BigInt(offset));
  payload[24] = Number(reset);
  payload.set(content, 25);
  return readFrame(frame(Frame.snapshot, 'session', payload).buffer);
}

test('native textarea changes append, replace or remove terminal text', () => {
  assert.equal(terminalInputDelta('ls', 'ls 文件'), ' 文件');
  assert.equal(terminalInputDelta('ls 文件', 'ls 目录'), '\x7f\x7f目录');
  assert.equal(terminalInputDelta('ls 👨‍👧', 'ls '), '\x7f');
  assert.equal(terminalInputDelta('unchanged', 'unchanged'), '');
});

test('touch paging uses distance or a flick in the drag direction', () => {
  assert.equal(shouldPage(-70, 360, 0), false);
  assert.equal(shouldPage(-101, 360, 0), true);
  assert.equal(shouldPage(24, 360, 0.8), true);
  assert.equal(shouldPage(24, 360, -0.8), false);
  assert.equal(shouldPage(10, 360, 1), false);
});

test('touch selection includes both columns of a wide glyph', () => {
  const characters = [
    {text: '你', width: 2}, {text: '', width: 0},
    {text: '好', width: 2}, {text: '', width: 0},
    {text: ' ', width: 1}, {text: 'q', width: 1},
  ];
  const line = {
    getCell(column) {
      const cell = characters[column];
      if (cell) return {getWidth: () => cell.width, getChars: () => cell.text};
    },
  };
  const term = {cols: characters.length, buffer: {active: {getLine: () => line}}};
  assert.deepEqual(terminalCellRange(term, 7), [6, 8]);
  assert.deepEqual(terminalCellRange(term, 9, true), [6, 10]);
  assert.deepEqual(terminalCellRange(term, 10, true), [10, 11]);
});

test('binary frames enforce protocol and length boundaries', () => {
  assert.deepEqual([...resize(300, 513)], [1, 44, 2, 1]);
  assert.throws(() => resize(0, 65536));
  assert.throws(() => frame(Frame.stdin, 'x'.repeat(65536)));
  assert.equal(readFrame(new Uint8Array([2, 2, 0, 1, 97]).buffer), undefined);
  assert.equal(readFrame(new Uint8Array([1, 2, 0, 16, 97]).buffer), undefined);
  assert.equal(readFrame(new Uint8Array([1, 2, 0, 1, 255]).buffer), undefined);
  assert.equal(readFrame(frame(Frame.snapshot, 'a').buffer), undefined);
  assert.equal(rawSnapshot(2n ** 53n, new Uint8Array()), undefined);
  const out = rawSnapshot(511, utf8.encode('终端'), true);
  assert.equal(out.requestId, requestId);
  assert.equal(out.offset, 511);
  assert.equal(out.reset, true);
  assert.deepEqual(out.bytes, utf8.encode('终端'));
});

test('raw replay merges snapshot and live output across a split Chinese character', () => {
  const requests = [];
  let output = '';
  let decoder = new TextDecoder();
  const terminal = {
    reset() { output = ''; decoder = new TextDecoder(); },
    write(data, callback) {
      if (data instanceof Uint8Array) output += decoder.decode(data, {stream: true});
      else output += data;
      callback?.();
    },
  };
  const replay = new TerminalReplay({sessionId: 'session', terminal, request: msg => requests.push(msg), requestId: () => requestId});
  const bytes = utf8.encode('中文');
  replay.sync(2);
  assert.deepEqual(requests.at(-1), {sessionId: 'session', streamRequestId: requestId});
  replay.receive({...rawSnapshot(0, bytes), requestId: 'unrelated'});
  replay.receive({type: 'session_sync', content: 'old protocol'});
  assert.equal(replay.ready, false);
  replay.receive(rawSnapshot(0, bytes.subarray(0, 2)));
  assert.equal(replay.ready, true);
  replay.receive({type: Frame.stdout, bytes});
  replay.receive({type: Frame.offsetStdout, offset: 1, bytes: bytes.subarray(1)});
  assert.equal(output, '中文');
  replay.disconnect();
  replay.sync(2);
  assert.equal(requests.at(-1).offset, 6);
  replay.receive(rawSnapshot(6, utf8.encode('候')));
  assert.equal(output, '中文候');
  replay.receive({type: Frame.offsetStdout, offset: 13, bytes: new Uint8Array([97])});
  assert.equal(requests.at(-1).offset, 9);
  assert.equal(replay.ready, false);
  replay.receive(rawSnapshot(12, utf8.encode('新历史'), true));
  assert.equal(output, '新历史');
});

test('legacy replay requests a full snapshot and displays plain binary output', () => {
  const events = [];
  const terminal = {
    reset: () => events.push('reset'),
    write(value, callback) { if (value.length) events.push(value); callback?.(); },
  };
  const replay = new TerminalReplay({sessionId: 'session', terminal, request: msg => events.push(msg)});
  replay.sync(1);
  replay.receive({type: Frame.stdout, bytes: utf8.encode('overlap')});
  replay.receive({type: 'session_sync', content: 'previous output'});
  replay.receive({type: Frame.stdout, bytes: utf8.encode('continued')});
  assert.deepEqual(events, [{sessionId: 'session'}, 'reset', 'previous output', utf8.encode('continued')]);
});

test('restoring an 80-column zsh prompt in a narrow terminal preserves real percent signs', async () => {
  const mark = '\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m';
  const promptPadding = mark + ' '.repeat(79) + '\r \r\r\x1b[0m\x1b[27m\x1b[24m\x1b[J';
  const history = promptPadding + 'shell% \r\n100% done' + promptPadding + 'shell% ';
  const bytes = utf8.encode(history);
  for (const mode of [1, 2]) {
    const terminal = new xterm.Terminal({cols: 51, rows: 8});
    try {
      const requests = [];
      const replay = new TerminalReplay({sessionId: 'session', terminal, request: fields => requests.push(fields), requestId: () => requestId});
      replay.sync(mode);
      replay.receive(mode === 1 ? {type: 'session_sync', content: history} : rawSnapshot(0, bytes));
      await new Promise(resolve => terminal.write('', resolve));
      const lines = [0, 1, 2].map(row => terminal.buffer.active.getLine(row).translateToString(true).trimEnd());
      assert.deepEqual(lines, ['shell%', '100% done%', 'shell%']);
      if (mode === 2) {
        replay.disconnect();
        replay.sync(mode);
        assert.equal(requests.at(-1).offset, bytes.length);
      }
    } finally {
      terminal.dispose();
    }
  }
});

test('wheel reports are preserved without synthesizing cursor keys in alternate screen', () => {
  const term = {buffer: {active: {type: 'alternate'}}, modes: {mouseTrackingMode: 'none'}};
  assert.equal(passWheelThrough(term), false);
  term.modes.mouseTrackingMode = 'any';
  assert.equal(passWheelThrough(term), true);
  term.modes.mouseTrackingMode = 'none';
  term.buffer.active.type = 'normal';
  assert.equal(passWheelThrough(term), true);
});

test('a restored shell does not inherit mouse reporting from the previous program', async () => {
  const mouseMode = '\x1b[?1049h\x1b[?1003h\x1b[?1004h\x1b[?1006h';
  const history = '已有输出\r\n' + mouseMode + 'old full-screen program' +
    '\r\n\x1b[90m[horizon] session restored - new shell in /tmp\x1b[0m\r\nshell% ';
  const bytes = utf8.encode(history);
  for (const mode of [1, 2]) {
    const terminal = new xterm.Terminal({cols: 80, rows: 8});
    try {
      const requests = [];
      const replay = new TerminalReplay({sessionId: 'session', terminal, request: msg => requests.push(msg), requestId: () => requestId});
      replay.sync(mode);
      replay.receive(mode === 1 ? {type: 'session_sync', content: history} : rawSnapshot(0, bytes));
      await new Promise(resolve => terminal.write('', resolve));
      assert.equal(terminal.buffer.active.type, 'normal');
      assert.equal(terminal.modes.mouseTrackingMode, 'none');
      assert.equal(terminal.modes.sendFocusMode, false);
      assert.equal(terminal.buffer.active.getLine(0).translateToString(true), '已有输出');
      if (mode === 2) {
        replay.sync(mode);
        assert.equal(requests.at(-1).offset, bytes.length);
        replay.receive(rawSnapshot(bytes.length, utf8.encode(mouseMode)));
      } else {
        replay.receive({type: Frame.stdout, bytes: utf8.encode(mouseMode)});
      }
      await new Promise(resolve => terminal.write('', resolve));
      assert.equal(terminal.modes.mouseTrackingMode, 'any');
    } finally {
      terminal.dispose();
    }
  }
});

test('IME Enter is forwarded and shell Ctrl-C remains a terminal shortcut', () => {
  assert.equal(modifiedEnter({key: 'Enter', shiftKey: true, isComposing: true}), false);
  assert.equal(modifiedEnter({key: 'Enter', altKey: true, keyCode: 229}), false);
  assert.equal(modifiedEnter({key: 'Enter', shiftKey: true}), true);
  assert.equal(clipboardShortcut({type: 'keydown', key: 'c', ctrlKey: true}, true), undefined);
  assert.equal(clipboardShortcut({type: 'keydown', key: 'c', metaKey: true}, true), 'copy');
});

test('Pinyin offers exact phrases and fallback characters with the consumed prefix', () => {
  const dictionary = {ni: ['你', '尼'], _phrases: {nihao: ['你好']}};
  assert.deepEqual(pinyinCandidates(dictionary, 'nihao'), [
    {text: '你好', consumed: 5}, {text: '你', consumed: 2}, {text: '尼', consumed: 2},
  ]);
  assert.deepEqual(pinyinCandidates(dictionary, 'ni'), [{text: '你', consumed: 2}, {text: '尼', consumed: 2}]);
  assert.deepEqual(pinyinCandidates(dictionary, 'constructor'), []);
  assert.deepEqual(pinyinCandidates(dictionary, '你'), []);
});

test('all relay URLs keep credentials out of query parameters', () => {
  const url = connectionUrl({mode: 'relay', address: 'wss://relay.example', code: 'BH-EXAMPLE', token: 'test token', deviceKey: 'test key', deviceName: '测试', deviceType: 'web'});
  assert.equal(url.pathname, '/ws');
  assert.equal(url.searchParams.get('role'), 'voyager');
  assert.equal(url.searchParams.get('session'), 'BH-EXAMPLE');
  assert(!url.searchParams.has('device_key'));
  assert(!url.searchParams.has('token'));
  assert.throws(() => connectionUrl({mode: 'relay', address: 'wss://relay.example', code: 'ABC123'}));
  assert.equal(url.searchParams.get('device_name'), '测试');
  assert.throws(() => connectionUrl({mode: 'lan', address: 'ws://test/xyz?token=secret'}));
  assert.throws(() => connectionUrl({mode: 'lan', address: 'https://test'}));
  const official = connectionUrl({
    mode: 'relay', address: DEFAULT_RELAY, code: 'BH-EXAMPLE', token: 'legacy-token',
    deviceKey: 'legacy-key', relayCredential: 'managed-grant', deviceType: 'web',
  });
  assert.equal(official.searchParams.get('session'), 'BH-EXAMPLE');
  assert(!official.searchParams.has('token'));
  assert(!official.searchParams.has('device_key'));
  assert(!official.href.includes('managed-grant'));
});

test('managed Voyager presents and refreshes its grant inside the WebSocket', t => {
  const previous = globalThis.WebSocket;
  let socket;
  class FixtureSocket {
    static OPEN = 1;
    sent = [];

    constructor(url, protocol) {
      this.url = url.href;
      this.protocol = protocol;
      socket = this;
    }

    send(text) { this.sent.push(JSON.parse(text)); }
    close() {}
  }
  globalThis.WebSocket = FixtureSocket;
  let approved;
  const received = [];
  const connection = new TerminalConnection({
    receive: message => received.push(message),
    status() {},
    disconnected() {},
    paired: profile => { approved = profile; },
  });
  t.after(() => {
    connection.disconnect();
    globalThis.WebSocket = previous;
  });
  connection.connect({mode: 'relay', address: 'wss://custom-relay.example/ws', code: 'BH-EXAMPLE', relayCredential: 'saved-grant'});
  socket.readyState = FixtureSocket.OPEN;
  socket.onopen();
  assert.equal(socket.protocol, 'blackhole-relay-v1');
  assert(!socket.url.includes('saved-grant'));
  assert.deepEqual(socket.sent[0], {v: 1, type: 'relay_auth', credential: 'saved-grant'});
  socket.onmessage({data: JSON.stringify({
    type: 'pairing_result', approved: true, assignedKey: 'device-key', relayCredential: 'renewed-grant',
  })});
  assert.equal(approved.deviceKey, 'device-key');
  assert.equal(approved.relayCredential, 'renewed-grant');
  assert.equal(connection.connected, false);
  assert.deepEqual(socket.sent.at(-1), {v: 1, type: 'list'});

  // Older Horizon versions send the sessions and groups separately.
  socket.onmessage({data: JSON.stringify({type: 'session_list', sessions: ['old'], terminalStream: 2})});
  assert.deepEqual(socket.sent.at(-1), {v: 1, type: 'group_list'});
  socket.onmessage({data: JSON.stringify({type: 'session_closed', sessionId: 'old'})});
  socket.onmessage({data: JSON.stringify({type: 'session_created', sessionId: 'new'})});
  assert.equal(connection.connected, false);
  assert.deepEqual(received, []);

  const groups = [{id: 'default', name: 'Default', sessionIds: ['new']}];
  socket.onmessage({data: JSON.stringify({type: 'group_sync', groups})});
  assert.equal(connection.connected, true);
  assert.deepEqual(received, [{type: 'session_list', sessions: ['new'], terminalStream: 2, groups}]);
});

test('WireGuard promotion requires a verified tunnel peer and falls back to the live relay', async t => {
  const sockets = [];
  class FixtureSocket {
    static OPEN = 1;
    readyState = 0;
    sent = [];

    constructor(url, protocol) {
      this.url = String(url);
      this.protocol = protocol;
      sockets.push(this);
    }
    open() { this.readyState = FixtureSocket.OPEN; this.onopen?.(); }
    message(data) { this.onmessage?.({data}); }
    send(data) { this.sent.push(data); }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.();
    }
  }

  const original = globalThis.WebSocket;
  globalThis.WebSocket = FixtureSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const routes = [];
  const connected = new TerminalConnection({
    receive() {}, status() {}, disconnected() {}, paired() {},
    transportChanged: throughWireGuard => routes.push(throughWireGuard),
  });
  t.after(() => connected.disconnect());

  connected.connect({mode: 'relay', address: 'wss://relay.example/ws', code: 'BH-EXAMPLE', deviceType: 'desktop', deviceKey: 'device fixture'});
  const [relay] = sockets;
  relay.open();
  relay.message(JSON.stringify({type: 'pairing_result', approved: true}));
  relay.message(JSON.stringify({type: 'session_list', sessions: [], groups: []}));
  const promotion = connected.useWireGuard({serverIp: '10.13.37.1', lanPort: 9527});
  const direct = sockets[1];
  direct.open();
  direct.message(JSON.stringify({type: 'host_info', vpnPeer: false}));
  connected.send('relay terminal data');
  assert.equal(relay.sent.at(-1), 'relay terminal data');
  assert.deepEqual(routes, []);

  direct.message(JSON.stringify({type: 'host_info', vpnPeer: true}));
  assert.equal(await promotion, true);
  assert.deepEqual(routes, [true]);
  connected.command('sync', {sessionId: 'session'});
  assert.deepEqual(JSON.parse(direct.sent.at(-1)), {v: 1, type: 'sync', sessionId: 'session'});
  connected.command('group_list');
  assert.deepEqual(JSON.parse(relay.sent.at(-1)), {v: 1, type: 'group_list'});
  direct.close();
  connected.send('fallback terminal data');
  assert.equal(relay.sent.at(-1), 'fallback terminal data');
  assert.deepEqual(routes, [true, false]);
});


test('terminal workspace keeps shared group visibility and titles across reconnects', () => {
  const workspace = createTerminalWorkspace();
  workspace.panes.set('one', {title: 'PTY one'});
  workspace.panes.set('two', {title: 'PTY two'});
  workspace.syncGroups({
    groups: [
      {id: 'default', name: 'Default', sessionIds: ['missing']},
      {id: 'work', name: 'Work', sessionIds: ['two']},
    ],
    sessionNames: {two: 'Named by the host'},
  });

  assert.deepEqual(workspace.sessionIds('default'), ['one']);
  assert.deepEqual(workspace.sessionIds('work'), ['two']);
  assert.equal(workspace.titleFor('two', 0), 'Named by the host');
  workspace.resetGroups();
  assert.deepEqual(workspace.sessionIds('default'), ['one', 'two']);
  assert.equal(workspace.titleFor('two', 1), 'PTY two');
});
