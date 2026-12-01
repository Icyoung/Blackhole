const keys = {
  Esc: '\x1b', Tab: '\t', '⌫': '\x7f', '↵': '\r', Space: ' ',
  '↑': 'A', '↓': 'B', '→': 'C', '←': 'D',
  Home: '\x1b[H', End: '\x1b[F', PgU: '\x1b[5~', PgD: '\x1b[6~',
  '^C': '\x03', '^Z': '\x1a', '^D': '\x04', '^L': '\x0c',
  '⇧Tab': '\x1b[Z', '⇧↵': '\x1b\r', 'W⌫': '\x17', '⌦': '\x1b[3~',
};
const characterRows = [
  ['Esc', ...'1234567890', '⌫'],
  ['Tab', ...'qwertyuiop', '-'],
  ['Ctrl', ...'asdfghjkl', ';', '↵'],
  ['Shift', ...'zxcvbnm', ',', '.', '/'],
];
const functionRows = [
  ['Esc', ...'!@#$%^&*()', '⌦'],
  ['Tab', '`', '~', '[', ']', '{', '}', '-', '=', '+', '\\', "'"],
  ['Ctrl', 'Home', '↑', 'PgU', 'PgD', '↓', 'End', '←', '→', '|', ':', '↵'],
  ['Shift', '^C', '^Z', '^D', '^L', '⇧Tab', '⇧↵', 'W⌫', 'Bot', '?', '⌫'],
];
const bottomRow = ['Fn', 'Alt', 'Space', '中'];
const controls = ['Fn', 'Ctrl', 'Alt', 'Shift', '中'];
const shifted = Object.fromEntries([...('1234567890-=[];\',./')].map((key, i) =>
  [key, '!@#$%^&*()_+{}:"<>?'[i]]));

export function mountKeyboard(element, send, applicationCursor, scrollToBottom) {
  const modifiers = new Set();
  const buttons = new Map();
  const candidates = document.createElement('div');
  const preedit = document.createElement('span');
  const candidateList = document.createElement('div');
  candidates.className = 'candidates';
  candidates.setAttribute('role', 'group');
  candidates.setAttribute('aria-label', 'Pinyin candidates');
  preedit.className = 'candidate-preedit';
  preedit.setAttribute('aria-live', 'polite');
  candidateList.className = 'candidate-list';
  candidates.append(preedit, candidateList);
  let input = '';
  let suggestions = [];
  let worker;
  let chinese = false;
  let fn = false;
  let fnLocked = false;
  let lastFnTap = -Infinity;
  let spaceDown;
  let spaceSwiped = false;

  function renderCandidates(unavailable = false) {
    candidates.hidden = !chinese;
    preedit.hidden = !input;
    preedit.textContent = unavailable ? input + ' · Pinyin dictionary unavailable' : input;
    candidateList.replaceChildren(...suggestions.map(({text}, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = text;
      button.onpointerdown = event => event.preventDefault();
      button.onclick = () => commit(index);
      return button;
    }));
    candidateList.scrollLeft = 0;
  }

  function updateInput(next) {
    input = next;
    suggestions = [];
    renderCandidates();
    if (!input) return;
    worker ??= new Worker(new URL('./pinyin.worker.js', import.meta.url), {type: 'module'});
    worker.onmessage = ({data}) => {
      if (data.input !== input) return;
      suggestions = data.candidates;
      renderCandidates(data.unavailable);
    };
    worker.postMessage(input);
  }

  function commit(index) {
    const candidate = suggestions[index];
    if (!candidate) return false;
    send(candidate.text);
    updateInput(input.slice(candidate.consumed));
    return true;
  }

  function tap(key) {
    if (key === 'Fn') {
      const now = performance.now();
      if (now - lastFnTap < 300) {
        fnLocked = !fnLocked;
        fn = fnLocked;
        lastFnTap = -Infinity;
      } else {
        fn = !fn;
        fnLocked = false;
        lastFnTap = now;
      }
      renderKeys();
      return;
    }
    if (key === '中') {
      if (input) { send(input); updateInput(''); }
      chinese = !chinese;
      renderCandidates();
      refreshLabels();
      return;
    }
    if (['Ctrl', 'Alt', 'Shift'].includes(key)) {
      if (modifiers.has(key)) modifiers.delete(key);
      else modifiers.add(key);
      refreshLabels();
      return;
    }

    if (chinese && !modifiers.size) {
      if (/^[a-z]$/.test(key) && input.length < 40) { updateInput(input + key); return; }
      if (input && key === '⌫') { updateInput(input.slice(0, -1)); return; }
      if (input && key === 'Space' && commit(0)) return;
      if (input && /^[1-9]$/.test(key) && commit(Number(key) - 1)) return;
      if (input) { send(input); updateInput(''); }
    }

    if (key === 'Bot') {
      scrollToBottom();
      if (!fnLocked) { fn = false; renderKeys(); }
      return;
    }
    let output = keys[key] ?? key;
    if (['↑', '↓', '←', '→'].includes(key)) output = '\x1b' + (applicationCursor() ? 'O' : '[') + output;
    if (modifiers.has('Shift')) {
      if (key === '↵') output = '\x1b\r';
      else if (key === 'Tab') output = '\x1b[Z';
      else output = shifted[key] ?? output.toUpperCase();
    }
    if (modifiers.has('Ctrl') && /^[a-z@[\]\\^_?]$/i.test(output)) {
      output = output === '?' ? '\x7f' : String.fromCharCode(output.toUpperCase().charCodeAt(0) & 31);
    }
    if (modifiers.has('Alt')) output = '\x1b' + output;
    send(output);
    modifiers.clear();
    if (fn && !fnLocked) {
      fn = false;
      renderKeys();
    } else {
      refreshLabels();
    }
  }

  function refreshLabels() {
    for (const [key, button] of buttons) {
      if (controls.includes(key)) {
        button.setAttribute('aria-pressed', String(key === '中' ? chinese : key === 'Fn' ? fn : modifiers.has(key)));
      }
      button.textContent = key === '中' ? chinese ? '中' : 'EN'
        : key === 'Fn' ? fnLocked ? 'Fn•' : 'Fn'
        : key === 'Shift' ? '⇧'
        : modifiers.has('Shift') && !fn ? shifted[key] ?? key.toUpperCase() : key;
    }
  }

  function renderKeys() {
    buttons.clear();
    const rows = [...(fn ? functionRows : characterRows), bottomRow];
    element.replaceChildren(candidates, ...rows.map(keys => {
      const row = document.createElement('div');
      row.className = 'key-row';
      for (const key of keys) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.key = key;
        button.toggleAttribute('data-shortcut', key.length > 2 && key !== 'Space');
        button.toggleAttribute('data-modifier', controls.includes(key) || ['Esc', '↵', '⌫', '⌦', 'Tab'].includes(key));
        button.onclick = () => {
          if (key === 'Space' && spaceSwiped) { spaceSwiped = false; return; }
          tap(key);
        };
        button.onpointerdown = event => {
          if (key === 'Space') {
            spaceDown = [event.clientX, event.clientY];
            spaceSwiped = false;
            button.setPointerCapture(event.pointerId);
          }
          event.preventDefault();
        };
        if (key === 'Space') {
          button.onpointerup = event => {
            if (!spaceDown) return;
            const delta = [event.clientX - spaceDown[0], event.clientY - spaceDown[1]];
            spaceDown = undefined;
            const horizontal = Math.abs(delta[0]) > Math.abs(delta[1]);
            if (Math.abs(delta[horizontal ? 0 : 1]) < 22) return;
            spaceSwiped = true;
            tap(horizontal ? delta[0] < 0 ? '←' : '→' : delta[1] < 0 ? '↑' : '↓');
          };
          button.onpointercancel = () => { spaceDown = undefined; spaceSwiped = false; };
        }
        if (key === 'Shift') button.disabled = fn;
        if (key === '中') button.setAttribute('aria-label', 'Toggle Pinyin');
        if (key === 'Shift') button.setAttribute('aria-label', 'Shift');
        if (key === '↵') button.setAttribute('aria-label', 'Enter');
        if (key === '⌫') button.setAttribute('aria-label', 'Backspace');
        buttons.set(key, button);
        row.append(button);
      }
      return row;
    }));
    refreshLabels();
  }

  renderKeys();
  renderCandidates();
}
