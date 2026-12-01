const leaf = sessionId => ({type: 'leaf', sessionId});
const split = (axis, children, weights = children.map(() => 1)) =>
  children.length === 1 ? children[0] : {type: 'split', axis, weights, children};

export function fallbackLayout(ids, columns) {
  if (!ids.length) return null;
  const rowCount = Math.ceil(ids.length / Math.max(1, columns));
  const shortRowLength = Math.floor(ids.length / rowCount);
  const longerRows = ids.length % rowCount;
  const rows = [];
  let offset = 0;
  for (let row = 0; row < rowCount; row++) {
    const length = shortRowLength + (row < longerRows ? 1 : 0);
    rows.push(split('horizontal', ids.slice(offset, offset + length).map(leaf)));
    offset += length;
  }
  return split('vertical', rows);
}

export function automaticColumns(count, width, height) {
  const maxColumns = Math.min(count, Math.max(1, Math.floor(width / 280)));
  let bestColumns = 1;
  let bestScore = Infinity;
  for (let columns = 1; columns <= maxColumns; columns++) {
    const rows = Math.ceil(count / columns);
    const longestRow = Math.ceil(count / rows);
    const paneWidth = width / longestRow;
    const paneHeight = Math.max(1, height / rows);
    // Prefer readable terminal proportions and avoid very short rows.
    const aspectCost = Math.abs(Math.log(paneWidth / paneHeight / 1.6));
    const heightCost = Math.max(0, (150 - paneHeight) / 150) * 2;
    const balanceCost = (rows * longestRow - count) / count * .15;
    const score = aspectCost + heightCost + balanceCost;
    if (score < bestScore) {
      bestScore = score;
      bestColumns = longestRow;
    }
  }
  return bestColumns;
}

function cleanNode(node, depth = 0) {
  if (!node || depth > 20) return null;
  if (node.type === 'leaf') return typeof node.sessionId === 'string' && node.sessionId ? leaf(node.sessionId) : null;
  if (node.type !== 'split' || !['horizontal', 'vertical'].includes(node.axis)) return null;
  if (!Array.isArray(node.children) || node.children.length < 2 || node.children.length > 128) return null;
  const children = node.children.map(child => cleanNode(child, depth + 1));
  const weights = children.map((_, index) => Number(node.weights?.[index]) || 1);
  if (children.some(child => !child) || weights.some(weight => !Number.isFinite(weight) || weight <= 0)) return null;
  return split(node.axis, children, weights);
}

export function paneOrder(node) {
  return node.type === 'leaf' ? [node.sessionId] : node.children.flatMap(paneOrder);
}

function legacyRoot(saved) {
  if (saved?.schemaVersion !== 1 || !Array.isArray(saved.rows)) return null;
  const rows = saved.rows.filter(row => Array.isArray(row?.cells) && row.cells.length);
  if (!rows.length) return null;
  return split('vertical', rows.map(row => split(
    'horizontal', row.cells.map(cell => leaf(cell?.sessionId)), row.cells.map(cell => Number(cell?.weight) || 1),
  )), rows.map(row => Number(row.weight) || 1));
}

export function effectiveLayout(saved, ids, columns) {
  if (!ids.length || saved?.hasUserLayout === false) return fallbackLayout(ids, columns);
  const node = cleanNode(saved?.root ?? legacyRoot(saved));
  if (node) {
    const leaves = paneOrder(node);
    const known = new Set(leaves);
    if (known.size !== leaves.length) return fallbackLayout(ids, columns);
    const wanted = new Set(ids);
    const remaining = filterPanes(node, id => wanted.has(id));
    if (!remaining) return fallbackLayout(ids, columns);
    const added = fallbackLayout(ids.filter(id => !known.has(id)), columns);
    if (!added) return remaining;
    const newRows = added.axis === 'vertical' ? added.children : [added];
    if (remaining.axis !== 'vertical') return split('vertical', [remaining, ...newRows]);
    const average = remaining.weights.reduce((sum, weight) => sum + weight, 0) / remaining.children.length;
    return split('vertical', [...remaining.children, ...newRows], [...remaining.weights, ...newRows.map(() => average)]);
  }
  return fallbackLayout(ids, columns);
}

export function measureGrid(node) {
  const panes = new Map();
  const dividers = [];
  function measure(current, rect, path) {
    if (current.type === 'leaf') {
      panes.set(current.sessionId, rect);
      return;
    }
    const [x, y, width, height] = rect;
    const horizontal = current.axis === 'horizontal';
    const total = current.weights.reduce((sum, weight) => sum + weight, 0);
    let offset = 0;
    current.children.forEach((child, index) => {
      const fraction = current.weights[index] / total;
      measure(child, horizontal ? [x + width * offset, y, width * fraction, height]
        : [x, y + height * offset, width, height * fraction], [...path, index]);
      offset += fraction;
      if (index < current.children.length - 1) dividers.push({
        path, index, horizontal, extent: horizontal ? width : height,
        position: offset,
        rect: horizontal ? [x + width * offset, y, 0, height] : [x, y + height * offset, width, 0],
      });
    });
  }
  measure(node, [0, 0, 1, 1], []);
  return {panes, dividers};
}

export function resizeGrid(node, path, index, delta) {
  if (path.length) {
    const [childIndex, ...rest] = path;
    const children = node.children.slice();
    children[childIndex] = resizeGrid(children[childIndex], rest, index, delta);
    return {...node, children};
  }
  const weights = node.weights.slice();
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const adjacent = weights[index] + weights[index + 1];
  const minimum = adjacent * .15;
  weights[index] = Math.max(minimum, Math.min(adjacent - minimum, weights[index] + delta * total));
  weights[index + 1] = adjacent - weights[index];
  return {...node, weights};
}

function filterPanes(node, keep) {
  if (node.type === 'leaf') return keep(node.sessionId) ? node : null;
  const children = [];
  const weights = [];
  node.children.forEach((child, index) => {
    const next = filterPanes(child, keep);
    if (next) {
      children.push(next);
      weights.push(node.weights[index]);
    }
  });
  return children.length ? split(node.axis, children, weights) : null;
}

export function movePane(root, from, to, side) {
  if (from === to) return root;
  const order = paneOrder(root);
  if (!order.includes(from) || !order.includes(to)) return root;
  if (side === 'center') {
    function swap(node) {
      if (node.type === 'split') return {...node, children: node.children.map(swap)};
      if (node.sessionId === from) return leaf(to);
      if (node.sessionId === to) return leaf(from);
      return node;
    }
    return swap(root);
  }
  const axis = ['left', 'right'].includes(side) ? 'horizontal' : 'vertical';
  const before = ['left', 'top'].includes(side);
  function add(node) {
    if (node.type === 'leaf') {
      return node.sessionId === to ? split(axis, before ? [leaf(from), node] : [node, leaf(from)]) : node;
    }
    const targetIndex = node.children.findIndex(child => child.type === 'leaf' && child.sessionId === to);
    if (node.axis === axis && targetIndex !== -1) {
      const children = node.children.slice();
      const weights = node.weights.slice();
      children.splice(targetIndex + Number(!before), 0, leaf(from));
      const half = weights[targetIndex] / 2;
      weights.splice(targetIndex, 1, half, half);
      return split(axis, children, weights);
    }
    return {...node, children: node.children.map(add)};
  }
  return add(filterPanes(root, id => id !== from));
}

export function equalizeGrid(node) {
  return node.type === 'leaf' ? node : split(node.axis, node.children.map(equalizeGrid));
}

export function dropSide(rect, x, y) {
  const horizontal = (x - rect.left) / rect.width - .5;
  const vertical = (y - rect.top) / rect.height - .5;
  if (Math.abs(horizontal) <= .18 && Math.abs(vertical) <= .18) return 'center';
  return Math.abs(horizontal) > Math.abs(vertical)
    ? horizontal < 0 ? 'left' : 'right'
    : vertical < 0 ? 'top' : 'bottom';
}
