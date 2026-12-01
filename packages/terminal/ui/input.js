export function passWheelThrough(term) {
  return term.buffer.active.type !== 'alternate' || term.modes.mouseTrackingMode !== 'none';
}

export function modifiedEnter(event) {
  return event.key === 'Enter' && (event.shiftKey || event.altKey)
    && !event.ctrlKey && !event.metaKey && !event.isComposing && event.keyCode !== 229;
}

export function clipboardShortcut(event, hasSelection) {
  if (event.type !== 'keydown' || event.isComposing || event.altKey) return;
  const key = event.key.toLowerCase();
  const clipboardModifier = event.metaKey || (event.ctrlKey && event.shiftKey);
  if (clipboardModifier && key === 'c' && hasSelection) return 'copy';
  if (clipboardModifier && key === 'v') return 'paste';
}

const graphemeSegmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null;
const graphemes = text => graphemeSegmenter
  ? Array.from(graphemeSegmenter.segment(text), ({segment}) => segment)
  : Array.from(text);

export function terminalInputDelta(previous, current) {
  const oldText = graphemes(previous);
  const newText = graphemes(current);
  let start = 0;
  while (start < oldText.length && oldText[start] === newText[start]) start++;
  return '\x7f'.repeat(oldText.length - start) + newText.slice(start).join('');
}

export function mountIOSTerminalInput(surface, term) {
  const textarea = term.textarea;
  textarea.classList.add('ios-terminal-input');
  let previous = '';
  let composing = false;
  let commitTimer;
  function forward(text) {
    if (text) term.input(text.replace(/\n/g, '\r'), true);
  }

  function sync() {
    clearTimeout(commitTimer);
    commitTimer = undefined;
    if (composing || !textarea.isConnected) return;
    const current = textarea.value;
    const delta = terminalInputDelta(previous, current);
    previous = current;
    forward(delta);
    if (delta.includes('\n')) previous = textarea.value = '';
    const end = textarea.value.length;
    textarea.setSelectionRange(end, end);
  }

  function reset() {
    if (commitTimer !== undefined) sync();
    composing = false;
    previous = textarea.value = '';
  }

  // xterm's textarea owns focus and paste. Read native text edits before xterm
  // can also emit them through its input or composition listeners.
  function capture(type, handler) {
    surface.addEventListener(type, event => {
      if (event.target === textarea) handler(event);
    }, true);
  }

  capture('compositionstart', event => {
    if (commitTimer !== undefined) sync();
    composing = true;
    event.stopPropagation();
  });
  capture('compositionupdate', event => event.stopPropagation());
  capture('compositionend', event => {
    composing = false;
    commitTimer = setTimeout(sync, 0);
    event.stopPropagation();
  });
  capture('input', event => {
    event.stopPropagation();
    if (!event.isComposing) sync();
  });
  capture('beforeinput', event => {
    if (composing || event.isComposing || textarea.value || !event.cancelable) return;
    if (event.inputType === 'deleteContentBackward') {
      event.preventDefault();
      forward('\x7f');
    }
  });

  const printable = event => !event.metaKey && !event.ctrlKey && !event.altKey
    && [...event.key].length === 1;
  capture('keydown', event => {
    const editingBackspace = event.key === 'Backspace' && textarea.value &&
      !event.metaKey && !event.altKey && !event.ctrlKey;
    if (composing || event.isComposing || event.keyCode === 229 || printable(event) || editingBackspace) {
      event.stopPropagation();
      return;
    }
    if (!['Shift', 'Control', 'Alt', 'Meta', 'Dead'].includes(event.key)) reset();
  });
  capture('keypress', event => {
    if (printable(event) || event.isComposing || composing) event.stopPropagation();
  });
  capture('paste', reset);
  textarea.addEventListener('blur', reset);
  return reset;
}
