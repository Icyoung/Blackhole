const holdDuration = 450;
const dragSlop = 8;
const flickVelocity = 0.55; // CSS pixels per millisecond

export function shouldPage(offset, width, velocity) {
  return Math.abs(offset) >= width * 0.28 ||
    (Math.abs(offset) >= 18 && velocity * Math.sign(offset) >= flickVelocity);
}

export function terminalCellRange(term, index, word = false) {
  const row = Math.floor(index / term.cols);
  const line = term.buffer.active.getLine(row);
  let start = index % term.cols;
  const cell = line?.getCell(start);
  if (cell?.getWidth() === 0 && start > 0) start--;
  const leadingCell = line?.getCell(start);
  let end = start + (leadingCell?.getWidth() || 1);
  const isWord = column => /[\p{L}\p{N}\p{M}_]/u.test(line?.getCell(column)?.getChars() ?? '');
  if (word && isWord(start)) {
    while (start > 0) {
      const previous = start - (line.getCell(start - 1)?.getWidth() === 0 ? 2 : 1);
      if (previous < 0 || !isWord(previous)) break;
      start = previous;
    }
    while (end < term.cols && isWord(end)) end += line.getCell(end).getWidth() || 1;
  }
  return [row * term.cols + start, row * term.cols + end];
}

export function mountTerminalTouch(surface, term, {enabled, copy, beginPage, beginBack, backEdgeWidth = 24}) {
  surface.dataset.terminalTouch = '';
  surface.parentElement.dataset.terminalTouch = '';
  const screen = term.element.querySelector('.xterm-screen');
  const handles = ['start', 'end'].map(edge => {
    const handle = document.createElement('span');
    handle.className = 'terminal-selection-handle';
    handle.dataset.selectionEdge = edge;
    handle.setAttribute('aria-hidden', 'true');
    handle.hidden = true;
    surface.append(handle);
    return handle;
  });
  const copyButton = document.createElement('button');
  copyButton.type = 'button';
  copyButton.className = 'terminal-selection-copy';
  copyButton.textContent = 'Copy';
  copyButton.hidden = true;
  surface.append(copyButton);

  let touch;
  let selectionBuffer;
  let selectionColumns;
  let showCopyButton = false;

  function showSelectionControls() {
    const selection = term.getSelectionPosition();
    const buffer = term.buffer.active;
    const bounds = screen.getBoundingClientRect();
    const surfaceBounds = surface.getBoundingClientRect();
    const lineHeight = bounds.height / term.rows;
    const visibleHandles = [];
    for (const [index, handle] of handles.entries()) {
      const position = index ? selection?.end : selection?.start;
      let row = position?.y - buffer.viewportY;
      let column = position?.x;
      if (index && column === 0) {
        row--;
        column = term.cols;
      }
      handle.hidden = !selectionBuffer || !position || row < 0 || row >= term.rows || !bounds.width;
      if (handle.hidden) continue;
      const x = bounds.left - surfaceBounds.left + column * bounds.width / term.cols;
      const y = bounds.top - surfaceBounds.top + (row + 1) * lineHeight;
      handle.style.left = x + 'px';
      handle.style.top = y + 'px';
      visibleHandles.push({x, y});
    }
    copyButton.hidden = !showCopyButton || visibleHandles.length === 0;
    if (copyButton.hidden) return;
    const first = visibleHandles[0];
    const last = visibleHandles[visibleHandles.length - 1];
    const x = first.y === last.y ? (first.x + last.x) / 2 : first.x;
    const margin = 6;
    const {offsetWidth: width, offsetHeight: height} = copyButton;
    const above = first.y - lineHeight - height - margin;
    const below = last.y + 14;
    const y = above >= margin ? above : Math.min(below, surface.clientHeight - height - margin);
    copyButton.style.left = Math.max(margin, Math.min(x - width / 2, surface.clientWidth - width - margin)) + 'px';
    copyButton.style.top = Math.max(margin, y) + 'px';
  }

  copyButton.addEventListener('mousedown', event => event.preventDefault());
  copyButton.addEventListener('click', async () => {
    if (!enabled() || copyButton.hidden) return;
    const selection = term.getSelectionPosition();
    const text = term.getSelection();
    if (!text) return;
    let copied = false;
    try {
      copied = await copy(text);
    } catch {
      // Keep the action available so the user can retry.
    }
    if (copyButton.hidden || term.getSelection() !== text ||
      JSON.stringify(term.getSelectionPosition()) !== JSON.stringify(selection)) return;
    if (copied) {
      clearSelection();
    } else {
      copyButton.textContent = 'Copy failed';
      showSelectionControls();
    }
  });

  function clearSelection() {
    if (selectionBuffer) term.clearSelection();
    selectionBuffer = undefined;
    showCopyButton = false;
    showSelectionControls();
  }

  function cellAt(x, y) {
    const bounds = screen.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const column = Math.max(0, Math.min(term.cols - 1, Math.floor((x - bounds.left) * term.cols / bounds.width)));
    const row = Math.max(0, Math.min(term.rows - 1, Math.floor((y - bounds.top) * term.rows / bounds.height)));
    return (term.buffer.active.viewportY + row) * term.cols + column;
  }

  function selectRange(start, end) {
    showCopyButton = false;
    term.select(start % term.cols, Math.floor(start / term.cols), end - start);
    showSelectionControls();
  }

  function hold(gesture) {
    if (touch !== gesture || !enabled()) return;
    const cell = cellAt(gesture.x, gesture.y);
    if (cell === undefined) return;
    gesture.mode = 'select';
    selectionBuffer = term.buffer.active.type;
    selectionColumns = term.cols;
    gesture.anchor = terminalCellRange(term, cell, true);
    selectRange(...gesture.anchor);
  }

  function changeSelection(gesture, finger) {
    const cell = cellAt(finger.clientX - gesture.handleOffsetX, finger.clientY - gesture.handleOffsetY);
    if (cell === undefined) return;
    const [start, end] = terminalCellRange(term, cell);
    const [anchorStart, anchorEnd] = gesture.anchor;
    selectRange(Math.min(start, anchorStart), Math.max(end, anchorEnd));
  }

  function cancel() {
    clearTimeout(touch?.timer);
    touch?.page?.finish(false);
    touch = undefined;
  }

  term.onSelectionChange(showSelectionControls);
  term.onScroll(showSelectionControls);
  term.onResize(clearSelection);
  term.buffer.onBufferChange(clearSelection);

  surface.addEventListener('contextmenu', event => {
    if (touch && enabled()) event.preventDefault();
  });
  surface.addEventListener('touchstart', event => {
    if (event.touches.length !== 1) {
      cancel();
      return;
    }
    if (!enabled() || event.target.closest('.scrollbar, .terminal-selection-copy')) return;
    const finger = event.touches[0];
    const edge = event.target.closest('[data-selection-edge]')?.dataset.selectionEdge;
    const gesture = touch = {
      id: finger.identifier, x: finger.clientX, y: finger.clientY,
      lastY: finger.clientY, remainder: 0, samples: [[finger.clientX, event.timeStamp]],
      handleOffsetX: 0, handleOffsetY: 0,
    };
    const old = edge && term.getSelectionPosition();
    if (old && selectionBuffer === term.buffer.active.type && selectionColumns === term.cols) {
      const fixed = edge === 'start' ? old.end : old.start;
      const index = fixed.y * term.cols + fixed.x - (edge === 'start' ? 1 : 0);
      gesture.anchor = terminalCellRange(term, index);
      const handle = event.target.getBoundingClientRect();
      gesture.handleOffsetX = finger.clientX - (handle.left + handle.width / 2) + (edge === 'end' ? 1 : 0);
      gesture.handleOffsetY = finger.clientY - (handle.top - 1);
      gesture.mode = 'select';
      showCopyButton = false;
      showSelectionControls();
      event.preventDefault();
    } else {
      gesture.timer = setTimeout(() => hold(gesture), holdDuration);
    }
  }, {passive: false});

  surface.addEventListener('touchmove', event => {
    if (!touch) return;
    if (event.touches.length !== 1 || !enabled()) {
      cancel();
      return;
    }
    const finger = event.touches[0];
    const gesture = touch;
    if (finger.identifier !== gesture.id) return;
    const dx = finger.clientX - gesture.x;
    const dy = finger.clientY - gesture.y;
    if (!gesture.mode && Math.max(Math.abs(dx), Math.abs(dy)) >= dragSlop) {
      clearTimeout(gesture.timer);
      clearSelection();
      gesture.mode = Math.abs(dx) > Math.abs(dy) ? 'page' : 'scroll';
      if (gesture.mode === 'page') {
        gesture.back = !!beginBack && gesture.x <= backEdgeWidth && dx > 0;
        gesture.page = gesture.back ? beginBack() : beginPage();
      }
    }
    if (!gesture.mode) return;
    if (event.cancelable) event.preventDefault();
    if (gesture.mode === 'select') {
      changeSelection(gesture, finger);
    } else if (gesture.mode === 'page') {
      gesture.page?.move(dx);
      gesture.samples = gesture.samples.filter(([, time]) => event.timeStamp - time <= 100);
      gesture.samples.push([finger.clientX, event.timeStamp]);
    } else {
      const delta = gesture.lastY - finger.clientY;
      gesture.lastY = finger.clientY;
      if (term.modes.mouseTrackingMode !== 'none') {
        term.element.dispatchEvent(new WheelEvent('wheel', {
          deltaY: delta, clientX: finger.clientX, clientY: finger.clientY, bubbles: true, cancelable: true,
        }));
      } else if (term.buffer.active.type === 'normal') {
        const lineHeight = screen.offsetHeight / term.rows;
        if (!lineHeight) return;
        gesture.remainder += delta;
        const lines = Math.trunc(gesture.remainder / lineHeight);
        gesture.remainder -= lines * lineHeight;
        if (lines) term.scrollLines(lines);
      }
    }
  }, {passive: false});

  surface.addEventListener('touchend', event => {
    const gesture = touch;
    const finger = gesture && Array.from(event.changedTouches).find(item => item.identifier === gesture.id);
    if (!finger) return;
    clearTimeout(gesture.timer);
    touch = undefined;
    if (!enabled()) {
      gesture.page?.finish(false);
      return;
    }
    if (!gesture.mode) {
      clearSelection();
      return;
    }
    if (event.cancelable) event.preventDefault();
    if (gesture.mode === 'select') {
      showCopyButton = !!term.getSelection();
      copyButton.textContent = 'Copy';
      showSelectionControls();
    } else if (gesture.mode === 'page' && gesture.page) {
      const sample = gesture.samples.find(([, time]) => event.timeStamp - time <= 110);
      const velocity = sample ? (finger.clientX - sample[0]) / Math.max(1, event.timeStamp - sample[1]) : 0;
      const distance = finger.clientX - gesture.x;
      gesture.page.finish((!gesture.back || distance > 0) && shouldPage(distance, surface.clientWidth, velocity));
    }
  }, {passive: false});
  surface.addEventListener('touchcancel', cancel);

  return () => {
    cancel();
    clearSelection();
  };
}
