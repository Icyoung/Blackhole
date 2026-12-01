import {Frame, hex} from './protocol.js';

const zshPromptPadding = /\x1b\[1m\x1b\[7m[%#]\x1b\[27m\x1b\[1m\x1b\[0m( +)(?=\r \r)/g;
const restoreBanner = /\r\n\x1b\[90m\[horizon\] session restored - new shell(?= |\x1b\[0m)/g;
// Finish synchronized output, disable mouse tracking and encoding, and return
// to the normal screen before resetting the new shell's terminal modes.
const shellReset = '\x1b[?2026;9;1000;1002;1003;1006;1016;1047l\x1b[!p';
const shellResetBytes = new TextEncoder().encode(shellReset);
const byteText = new TextDecoder('latin1');

function prepareHistory(data, cols) {
  const fitted = fitPromptPadding(data, cols);
  if (typeof fitted === 'string') return fitted.replace(restoreBanner, banner => shellReset + banner);

  // Use a one-code-unit-per-byte view for the ASCII marker. Insert display
  // controls without re-encoding the original bytes or affecting wire offsets.
  const matches = [...byteText.decode(fitted).matchAll(restoreBanner)];
  if (!matches.length) return fitted;
  const result = new Uint8Array(fitted.length + matches.length * shellResetBytes.length);
  let source = 0;
  let written = 0;
  for (const {index} of matches) {
    result.set(fitted.subarray(source, index), written);
    written += index - source;
    result.set(shellResetBytes, written);
    written += shellResetBytes.length;
    source = index;
  }
  result.set(fitted.subarray(source), written);
  return result;
}

function fitPromptPadding(data, cols) {
  if (cols < 2 || !Number.isFinite(cols)) return data;
  const paddingLimit = cols - 1;
  if (typeof data === 'string') {
    return data.replace(zshPromptPadding, (mark, padding) =>
      mark.slice(0, mark.length - Math.max(0, padding.length - paddingLimit)));
  }

  // Match against a one-code-unit-per-byte view. Copy original bytes so this
  // does not decode or re-encode UTF-8 or change the protocol's byte offsets.
  let result;
  let source = 0;
  let written = 0;
  for (const match of byteText.decode(data).matchAll(zshPromptPadding)) {
    const extra = match[1].length - paddingLimit;
    if (extra <= 0) continue;
    const end = match.index + match[0].length;
    const prefix = data.subarray(source, end - extra);
    result ??= new Uint8Array(data.length);
    result.set(prefix, written);
    written += prefix.length;
    source = end;
  }
  if (!result) return data;
  result.set(data.subarray(source), written);
  return result.subarray(0, written + data.length - source);
}

export class TerminalReplay {
  #mode;
  #pending;
  #offset;
  #flush;

  constructor({sessionId, terminal, request, requestId = newRequestId}) {
    this.sessionId = sessionId;
    this.terminal = terminal;
    this.request = request;
    this.requestId = requestId;
  }

  get ready() {
    return this.#mode !== undefined && this.#pending === undefined && this.#flush === undefined;
  }

  disconnect() {
    this.#pending = undefined;
    this.#mode = undefined;
    this.#flush = undefined;
  }

  sync(mode) {
    this.#mode = mode;
    this.#pending = mode === 2 ? this.requestId() : true;
    const fields = {sessionId: this.sessionId};
    if (mode === 2) {
      fields.streamRequestId = this.#pending;
      if (this.#offset !== undefined) fields.offset = this.#offset;
    }
    this.request(fields);
  }

  receive(message) {
    if (this.#mode === 2) {
      if (message.type === Frame.snapshot) {
        if (message.requestId !== this.#pending) return;
        if (message.reset || this.#offset === undefined) {
          this.terminal.write('', () => this.terminal.reset());
          this.#offset = message.offset;
        }
        this.#pending = undefined;
        this.#writeOrdered(message, true);
        this.#markFlushed();
      } else if (message.type === Frame.offsetStdout && this.#pending === undefined) {
        this.#writeOrdered(message);
      }
      return;
    }
    if (this.#mode !== 1) return;
    if (message.type === 'session_sync' && this.#pending && typeof message.content === 'string') {
      this.terminal.write('', () => this.terminal.reset());
      this.terminal.write(prepareHistory(message.content, this.terminal.cols));
      this.#offset = undefined;
      this.#pending = undefined;
      this.#markFlushed();
    } else if (message.type === Frame.stdout && this.#pending === undefined) {
      this.terminal.write(message.bytes);
    }
  }

  #markFlushed() {
    const marker = Symbol();
    this.#flush = marker;
    this.terminal.write('', () => {
      if (this.#flush === marker) this.#flush = undefined;
    });
  }

  #writeOrdered({offset, bytes}, snapshot = false) {
    if (offset > this.#offset) {
      this.sync(2);
      return;
    }
    const overlap = this.#offset - offset;
    if (overlap < bytes.length) {
      const data = bytes.subarray(overlap);
      this.terminal.write(snapshot ? prepareHistory(data, this.terminal.cols) : data);
      this.#offset = offset + bytes.length;
    }
  }
}

function newRequestId() {
  return hex(crypto.getRandomValues(new Uint8Array(16)));
}
