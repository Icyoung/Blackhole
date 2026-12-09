import {Terminal} from '@xterm/xterm';
import {FitAddon} from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {TerminalReplay} from '../transport/replay.js';
import {clipboardShortcut, modifiedEnter, mountIOSTerminalInput, passWheelThrough} from './input.js';
import {iconButton} from './icons.js';
import {terminalCodexColors, terminalTextSymbols, terminalTheme} from './terminal-theme.js';

export function mountTerminalPane({
  container, id, fontSize, theme, keyboard, nativeIOS,
  onClose, onFocus, onToggleGrid, onDragStart, onInput, modifyInput, onTitleChange, onSync,
}) {
  const element = document.createElement('div');
  element.className = 'pane';
  element.dataset.sessionId = id;
  const header = document.createElement('header');
  header.className = 'pane-header';
  const caption = document.createElement('span');
  const close = iconButton('close', 'Close terminal pane', onClose);
  close.classList.add('pane-close');
  header.append(caption, close);
  header.onclick = event => {
    if (!event.target.closest('button')) term.focus();
  };
  header.ondblclick = event => {
    if (event.target.closest('button')) return;
    onToggleGrid();
  };
  header.onpointerdown = event => onDragStart(element, event);
  const body = document.createElement('div');
  body.className = 'pane-body';
  element.append(header, body);
  container.append(element);
  const term = new Terminal({
    cursorBlink: true, scrollback: 10000, fontSize,
    fontFamily: '"JetBrains Mono", Menlo, Consolas, "Noto Emoji", "PingFang SC", "Noto Sans Mono", monospace',
    theme: terminalTheme(theme),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(body);
  term.loadAddon(terminalTextSymbols());
  term.loadAddon(terminalCodexColors());
  if (term.textarea) term.textarea.inputMode = keyboard ? 'none' : 'text';
  element.hidden = true;
  const replay = new TerminalReplay({
    sessionId: id,
    terminal: term,
    request: onSync,
  });
  const pane = {element, body, caption, term, fit, replay};
  if (nativeIOS) pane.resetInput = mountIOSTerminalInput(body, term);
  element.addEventListener('focusin', event => {
    if (body.contains(event.target)) onFocus();
  });
  term.onData(data => {
    // iOS textarea focus follows the software keyboard, not terminal session focus.
    if (nativeIOS && (data === '\x1b[I' || data === '\x1b[O')) return;
    const input = modifyInput(data);
    onInput(input);
    if (input !== data) pane.resetInput?.();
  });
  term.onBinary(data => onInput(Uint8Array.from(data, char => char.charCodeAt(0))));
  term.onTitleChange(title => {
    if (pane.title === title) return;
    pane.title = title;
    onTitleChange(id);
  });
  term.attachCustomWheelEventHandler(() => passWheelThrough(term));
  term.attachCustomKeyEventHandler(event => {
    const clipboard = clipboardShortcut(event, term.hasSelection());
    if (clipboard === 'copy') {
      event.preventDefault();
      navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
      return false;
    }
    // xterm handles the normal browser paste event. Keep terminal control
    // sequences from consuming the clipboard shortcut before it fires.
    if (clipboard === 'paste') return false;
    if (!modifiedEnter(event)) return true;
    if (event.type === 'keydown') onInput('\x1b\r');
    event.preventDefault();
    return false;
  });
  return pane;
}
