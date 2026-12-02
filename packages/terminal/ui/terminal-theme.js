const palette = colors => Object.fromEntries([
  'background', 'foreground', 'cursor', 'selectionBackground',
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
  'scrollbarSliderBackground', 'scrollbarSliderHoverBackground', 'scrollbarSliderActiveBackground',
].map((name, index) => [name, '#' + colors[index]]));

const light = palette([
  'ffffff', '171717', '171717', '1717172e',
  '18181b', 'b91c1c', '15803d', '92400e', '1d4ed8', '7e22ce', '0e7490', '4b5563',
  '52525b', 'dc2626', '166534', 'a16207', '2563eb', '9333ea', '0891b2', '111827',
  '00000045', '00000068', '00000088',
]);
const dark = palette([
  '0f0f0f', 'e4e4e4', 'f0f0f0', 'ffffff40',
  '27272a', 'f87171', '4ade80', 'facc15', '60a5fa', 'c084fc', '22d3ee', 'd4d4d8',
  '8b93a1', 'fca5a5', '86efac', 'fde047', '93c5fd', 'd8b4fe', '67e8f9', 'fafafa',
  'ffffff45', 'ffffff68', 'ffffff88',
]);

export const terminalTheme = mode => mode === 'dark' ? dark : light;

export function terminalTextSymbols() {
  let observer;
  function useTextPresentation(text) {
    // Keep the original codepoints in xterm's buffer for copying and replay.
    if (text.data.includes('\uFE0F')) text.data = text.data.replace(/\uFE0F/g, '');
  }
  return {
    activate(term) {
      const rows = term.element.querySelector('.xterm-rows');
      if (!rows) return;
      // xterm also replaces rendered rows directly when focus or selection changes.
      observer = new MutationObserver(changes => {
        for (const change of changes) {
          if (change.type === 'characterData') useTextPresentation(change.target);
          for (const node of change.addedNodes) {
            if (node.nodeType === Node.TEXT_NODE) {
              useTextPresentation(node);
            } else if (node.textContent?.includes('\uFE0F')) {
              const walker = rows.ownerDocument.createTreeWalker(node, NodeFilter.SHOW_TEXT);
              for (let text = walker.nextNode(); text; text = walker.nextNode()) useTextPresentation(text);
            }
          }
        }
      });
      observer.observe(rows, {childList: true, subtree: true, characterData: true});
    },
    dispose() {
      observer?.disconnect();
    },
  };
}

const codexText = /OpenAI\s+Codex\b|Ask\s+Codex\s+to\s+do\s+anything/i;
const codexFills = new Map([
  ['rgb(43,43,43)', 'prompt'], ['#2b2b2b', 'prompt'],
  ['rgb(53,53,53)', 'history'], ['#353535', 'history'],
]);

export function terminalCodexColors() {
  let observer;
  let writes;
  let renders;

  function markFill(span) {
    const fill = span.style.backgroundColor.replace(/\s/g, '').toLowerCase();
    const shade = codexFills.get(fill);
    if (shade) span.dataset.codexPromptShade = shade;
    else if (span.hasAttribute('data-codex-prompt-shade')) span.removeAttribute('data-codex-prompt-shade');
  }

  function markRows(node) {
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    if (node.matches('span')) markFill(node);
    for (const span of node.querySelectorAll('span[style]')) markFill(span);
  }

  return {
    activate(term) {
      const rows = term.element.querySelector('.xterm-rows');
      if (!rows) return;
      let previousLength = 0;

      function detect(start, end) {
        const buffer = term.buffer.active;
        let lineText = '';
        for (let index = start; index < Math.min(end, buffer.length); index++) {
          const line = buffer.getLine(index);
          if (!line) continue;
          if (!line.isWrapped) lineText = '';
          lineText += line.translateToString(true);
          if (!codexText.test(lineText)) continue;
          writes.dispose();
          renders.dispose();
          term.element.closest('.pane')?.setAttribute('data-codex-output', '');
          markRows(rows);
          observer = new MutationObserver(changes => {
            for (const change of changes) {
              if (change.type === 'attributes' && change.target.matches('span')) markFill(change.target);
              for (const node of change.addedNodes) markRows(node);
            }
          });
          observer.observe(rows, {childList: true, subtree: true, attributes: true, attributeFilter: ['style']});
          return;
        }
      }

      writes = term.onWriteParsed(() => {
        const length = term.buffer.active.length;
        const start = Math.max(0, Math.min(previousLength, length) - term.rows);
        previousLength = length;
        detect(start, length);
      });

      // A pane may receive its replay before it is visible or fitted.
      renders = term.onRender(({start, end}) => {
        const {viewportY} = term.buffer.active;
        detect(viewportY + start, viewportY + end + 1);
      });
    },
    dispose() {
      writes?.dispose();
      renders?.dispose();
      observer?.disconnect();
    },
  };
}
