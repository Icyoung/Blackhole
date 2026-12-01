const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});

export const Frame = Object.freeze({
  stdin: 1, stdout: 2, resize: 3, ping: 4, pong: 5, offsetStdout: 6, snapshot: 7,
});

export function frame(type, session, payload = new Uint8Array()) {
  const id = encoder.encode(session);
  if (id.length > 65535) throw new RangeError('Session ID exceeds protocol limit');
  const data = new Uint8Array(4 + id.length + payload.length);
  data.set([1, type, id.length >> 8, id.length & 255]);
  data.set(id, 4);
  data.set(payload, 4 + id.length);
  return data;
}

export function hex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function readFrame(buffer) {
  if (!(buffer instanceof ArrayBuffer)) return;
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 4 || bytes[0] !== 1) return;
  const type = bytes[1];
  const view = new DataView(buffer);
  const start = 4 + view.getUint16(2);
  if (start > bytes.length) return;
  if (type === Frame.pong && start === 4 && bytes.length === 4) return {type};
  if (![Frame.stdout, Frame.offsetStdout, Frame.snapshot].includes(type) || start === 4) return;
  let id;
  try {
    id = decoder.decode(bytes.subarray(4, start));
  } catch {
    return;
  }
  if (type === Frame.stdout) return {type, id, bytes: bytes.subarray(start)};

  const snapshot = type === Frame.snapshot;
  const offsetPosition = start + (snapshot ? 16 : 0);
  const payloadStart = offsetPosition + 8 + Number(snapshot);
  if (payloadStart > bytes.length) return;
  const offset = view.getUint32(offsetPosition) * 0x100000000 + view.getUint32(offsetPosition + 4);
  if (!Number.isSafeInteger(offset + bytes.length - payloadStart)) return;
  const result = {type, id, offset, bytes: bytes.subarray(payloadStart)};
  if (!snapshot) return result;
  const flags = bytes[payloadStart - 1];
  if (flags > 1) return;
  return {...result, requestId: hex(bytes.subarray(start, offsetPosition)), reset: flags === 1};
}

export function resize(rows, cols) {
  if (![rows, cols].every(size => Number.isInteger(size) && size > 0 && size <= 65535)) {
    throw new RangeError('Invalid terminal size');
  }
  const data = new Uint8Array(4);
  const view = new DataView(data.buffer);
  view.setUint16(0, rows);
  view.setUint16(2, cols);
  return data;
}
