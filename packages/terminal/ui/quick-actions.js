import {setIcon} from './icons.js';

const actions = [
  ['escape', 'ESC', 'Escape', '\x1b'],
  ['tab', 'TAB', 'Tab', '\t'],
  ['shift-tab', '⇧TAB', 'Shift+Tab', '\x1b[Z'],
  ['ctrl', 'CTRL', 'Ctrl', 'ctrl'],
  ['alt', 'ALT', 'Alt', 'alt'],
  ['shift-enter', '⇧↵', 'Shift+Enter', '\x1b\r'],
  ['up', '', 'Arrow Up', 'A', 'chevronUp'],
  ['down', '', 'Arrow Down', 'B', 'chevron'],
  ['left', '', 'Arrow Left', 'D', 'chevronLeft'],
  ['right', '', 'Arrow Right', 'C', 'chevronRight'],
  ['return', '', 'Return', '\r', 'return'],
  ['interrupt', 'CTRL+C', 'Interrupt (Ctrl+C)', '\x03'],
  ['bottom', '', 'Scroll to bottom', 'bottom', 'down'],
  ['paste', 'PASTE', 'Paste clipboard', 'paste'],
  ['copy', 'COPY', 'Copy selection', 'copy'],
];

const defaultShownActions = ['tab', 'down', 'left', 'right', 'up', 'bottom', 'paste', 'copy', 'return'];
const defaultHiddenActions = actions.map(([id]) => id).filter(id => !defaultShownActions.includes(id));
export const defaultQuickActions = {
  hiddenQuickActions: defaultHiddenActions,
  quickActionOrder: [...defaultShownActions, ...defaultHiddenActions],
};

export function mountQuickActions(container, activeTerminal, send, paste, editor) {
  const modifiers = new Map();
  const mask = new Set();
  const controls = new Map();
  let order = [];
  let shown = [];

  function clearModifiers() {
    for (const id of mask) modifiers.get(id).setAttribute('aria-pressed', 'false');
    mask.clear();
  }

  function applyModifiers(text) {
    if (mask.has('ctrl') && /^[a-z@[\]\\^_?]$/i.test(text)) {
      text = text === '?' ? '\x7f' : String.fromCharCode(text.toUpperCase().charCodeAt(0) & 31);
    }
    if (mask.has('alt')) text = '\x1b' + text;
    clearModifiers();
    return text;
  }

  for (const [id, label, hint, action, icon] of actions) {
    const button = document.createElement('button');
    button.dataset.action = id;
    button.textContent = label;
    if (icon) setIcon(button, icon);
    const previewKey = document.createElement('span');
    previewKey.className = 'quick-actions-preview-key';
    previewKey.dataset.action = id;
    previewKey.append(...[...button.childNodes].map(node => node.cloneNode(true)));
    editor.preview.append(previewKey);
    button.title = hint;
    button.setAttribute('aria-label', hint);
    button.onpointerdown = event => event.preventDefault();
    if (action === 'ctrl' || action === 'alt') {
      modifiers.set(action, button);
      button.setAttribute('aria-pressed', 'false');
      button.onclick = () => {
        if (!mask.delete(action)) mask.add(action);
        button.setAttribute('aria-pressed', String(mask.has(action)));
        activeTerminal()?.focus();
      };
    } else {
      if (action !== 'bottom') button.dataset.needsConnection = '';
      button.onclick = async () => {
        const terminal = activeTerminal();
        if (!terminal) return;
        if (action === 'paste') {
          const text = await navigator.clipboard?.readText().catch(() => '');
          if (text && activeTerminal() === terminal) paste(text);
        } else if (action === 'copy') {
          if (terminal.hasSelection()) await navigator.clipboard?.writeText(terminal.getSelection()).catch(() => {});
        } else if (action === 'bottom') {
          terminal.scrollToBottom();
        } else {
          const sequence = /^[A-D]$/.test(action)
            ? '\x1b' + (terminal.modes.applicationCursorKeysMode ? 'O' : '[') + action
            : action;
          send(applyModifiers(sequence));
        }
        if (activeTerminal() === terminal) terminal.focus();
      };
    }
    container.append(button);

    const chip = document.createElement('button');
    chip.type = 'button';
    const keyName = document.createElement('span');
    keyName.textContent = label || (action === 'bottom' ? 'Bottom' : hint);
    if (icon && action !== 'bottom' && action !== '\r') {
      keyName.textContent = '';
      setIcon(keyName, icon);
    }
    const grip = document.createElement('span');
    grip.className = 'quick-actions-chip-grip';
    grip.setAttribute('aria-hidden', 'true');
    chip.append(grip, keyName);

    let drag;
    let suppressClick = false;
    chip.onpointerdown = event => {
      if (!event.isPrimary || event.button !== 0) return;
      suppressClick = false;
      if (!button.hidden) drag = {pointerId: event.pointerId, x: event.clientX, y: event.clientY};
    };
    chip.onpointermove = event => {
      if (drag?.pointerId !== event.pointerId) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (!drag.bounds) {
        if (Math.hypot(dx, dy) < 8) return;
        drag.bounds = chip.getBoundingClientRect();
        chip.setPointerCapture(event.pointerId);
        chip.dataset.dragging = '';
        suppressClick = true;
      }
      chip.style.setProperty('--drag-x', `${dx}px`);
      chip.style.setProperty('--drag-y', `${dy}px`);
      controls.get(drag.target)?.chip.removeAttribute('data-drop-side');
      drag.target = findDropTarget(id, drag.bounds, event.clientX, event.clientY);
      if (drag.target && drag.target !== id) {
        const forward = shown.indexOf(drag.target) > shown.indexOf(id);
        controls.get(drag.target).chip.dataset.dropSide = forward ? 'after' : 'before';
      }
    };
    function endDrag(event) {
      if (drag?.pointerId !== event.pointerId) return;
      const target = drag.target;
      drag = undefined;
      chip.removeAttribute('data-dragging');
      chip.style.removeProperty('--drag-x');
      chip.style.removeProperty('--drag-y');
      controls.get(target)?.chip.removeAttribute('data-drop-side');
      if (event.type === 'pointerup' && target) moveShown(id, target);
    }
    chip.onpointerup = chip.onpointercancel = endDrag;
    chip.onlostpointercapture = event => {
      if (event.target === chip) endDrag(event);
    };
    chip.onkeydown = event => {
      if (button.hidden || !event.altKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      event.preventDefault();
      const offset = event.key === 'ArrowLeft' ? -1 : 1;
      moveShown(id, shown[shown.indexOf(id) + offset]);
      chip.focus({preventScroll: true});
    };
    chip.onclick = event => {
      if (suppressClick && event.detail > 0) return;
      editor.onVisibilityChange(id, button.hidden);
      if (event.detail === 0) chip.focus({preventScroll: true});
    };
    controls.set(id, {button, previewKey, chip, hint, grip});
  }

  function findDropTarget(source, sourceBounds, x, y) {
    const pool = editor.shown.getBoundingClientRect();
    const hitSlop = 12;
    if (x < pool.left - hitSlop || x > pool.right + hitSlop || y < pool.top - hitSlop || y > pool.bottom + hitSlop) return;
    let target;
    let bestDistance = Infinity;
    for (const id of shown) {
      const bounds = id === source ? sourceBounds : controls.get(id).chip.getBoundingClientRect();
      const distance = Math.hypot(
        Math.max(bounds.left - x, x - bounds.right, 0),
        Math.max(bounds.top - y, y - bounds.bottom, 0),
      );
      if (distance >= bestDistance) continue;
      target = id;
      bestDistance = distance;
    }
    return target;
  }

  function moveShown(id, target) {
    if (!target || target === id) return;
    const next = shown.filter(key => key !== id);
    next.splice(shown.indexOf(target), 0, id);
    const visible = new Set(shown);
    let index = 0;
    editor.onOrderChange(order.map(key => visible.has(key) ? next[index++] : key));
  }

  function setLayout(hiddenIds, orderIds) {
    const hidden = new Set(hiddenIds);
    order = [...new Set([...orderIds, ...controls.keys()])].filter(id => controls.has(id));
    shown = order.filter(id => !hidden.has(id));
    const fitRow = shown.length === defaultShownActions.length && defaultShownActions.every(id => shown.includes(id));
    container.toggleAttribute('data-fit-quick-actions', fitRow);
    editor.preview.toggleAttribute('data-fit-quick-actions', fitRow);
    let shownIndex = 0;
    let hiddenIndex = 0;
    for (const [position, id] of order.entries()) {
      const {button, previewKey, chip, hint, grip} = controls.get(id);
      const isHidden = hidden.has(id);
      button.hidden = previewKey.hidden = isHidden;
      grip.hidden = isHidden;
      if (isHidden && mask.delete(id)) button.setAttribute('aria-pressed', 'false');
      chip.setAttribute('aria-label', `${isHidden ? 'Show' : 'Hide'} ${hint}`);
      if (isHidden) chip.removeAttribute('aria-keyshortcuts');
      else chip.setAttribute('aria-keyshortcuts', 'Alt+ArrowLeft Alt+ArrowRight');
      if (container.children[position] !== button) container.insertBefore(button, container.children[position] ?? null);
      if (editor.preview.children[position] !== previewKey) {
        editor.preview.insertBefore(previewKey, editor.preview.children[position] ?? null);
      }
      const pool = isHidden ? editor.hidden : editor.shown;
      const index = isHidden ? hiddenIndex++ : shownIndex++;
      const current = pool.children[index];
      if (current !== chip) pool.insertBefore(chip, current ?? null);
    }
    editor.previewEmpty.hidden = editor.shownEmpty.hidden = shownIndex > 0;
    editor.hiddenEmpty.hidden = hiddenIndex > 0;
  }

  return {applyModifiers, setLayout};
}
