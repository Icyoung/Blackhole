import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {automaticColumns, dropSide, effectiveLayout, equalizeGrid, fallbackLayout, measureGrid, movePane, paneOrder, resizeGrid} from '../../packages/terminal/workspace/split-layout.js';

test('grid edits preserve pane IDs and proportional sizing', () => {
  const initial = fallbackLayout(['a', 'b', 'c'], 2);
  const enlarged = resizeGrid(initial, [0], 0, .25);
  assert.equal(measureGrid(enlarged).panes.get('a')[2], .75);
  assert.equal(measureGrid(initial).panes.get('a')[2], .5);
  const moved = movePane(enlarged, 'c', 'b', 'top');
  assert.deepEqual(paneOrder(moved), ['a', 'c', 'b']);
  assert.equal(measureGrid(moved).panes.get('b')[0], measureGrid(moved).panes.get('c')[0]);
  assert.notEqual(measureGrid(moved).panes.get('b')[1], measureGrid(moved).panes.get('c')[1]);
});

test('malformed layouts cannot duplicate panes or remove new sessions', () => {
  const duplicate = fallbackLayout(['a', 'a'], 2);
  const fallback = effectiveLayout({root: duplicate}, ['a', 'b'], 1);
  assert.deepEqual(paneOrder(fallback), ['a', 'b']);
  assert.equal(fallback.axis, 'vertical');
});

test('automatic layouts respond to aspect ratio and balance row counts without changing session order', () => {
  assert.equal(automaticColumns(2, 1200, 500), 2);
  assert.equal(automaticColumns(2, 500, 800), 1);
  const ids = ['a', 'b', 'c', 'd'];
  const layout = fallbackLayout(ids, 3);
  assert.deepEqual(layout.children.map(paneOrder), [['a', 'b'], ['c', 'd']]);
  assert.deepEqual(paneOrder(layout), ids);
});

test('manual layouts preserve their proportions as sessions are opened or closed', () => {
  const root = resizeGrid(fallbackLayout(['b', 'a', 'c'], 2), [0], 0, .2);
  const updated = effectiveLayout({root, hasUserLayout: true}, ['a', 'b', 'd'], 2);
  assert.deepEqual(paneOrder(updated), ['b', 'a', 'd']);
  assert.equal(measureGrid(updated).panes.get('b')[2], .7);
  assert.deepEqual(paneOrder(effectiveLayout({root, hasUserLayout: false}, ['a', 'b', 'c'], 2)), ['a', 'b', 'c']);
});

test('center drops swap panes, edge drops split the target, and balancing keeps the layout tree', () => {
  const root = resizeGrid(fallbackLayout(['a', 'b', 'c'], 3), [], 0, .1);
  const rect = {left: 0, top: 0, width: 200, height: 100};
  assert.equal(dropSide(rect, 100, 50), 'center');
  assert.equal(dropSide(rect, 195, 50), 'right');
  const moved = movePane(root, 'a', 'b', 'center');
  assert.deepEqual(paneOrder(moved), ['b', 'a', 'c']);
  assert.deepEqual(measureGrid(moved).panes.get('b'), measureGrid(root).panes.get('a'));
  const split = movePane(moved, 'c', 'a', 'bottom');
  assert.equal(split.children[1].axis, 'vertical');
  const balanced = equalizeGrid(split);
  assert.deepEqual(paneOrder(balanced), ['b', 'a', 'c']);
  assert.deepEqual(balanced.weights, [1, 1]);
  assert.deepEqual(balanced.children[1].weights, [1, 1]);
});

test('legacy saved rows still restore session order and weights', () => {
  const saved = {schemaVersion: 1, hasUserLayout: true, rows: [{cells: [
    {sessionId: 'b', weight: 3}, {sessionId: 'a', weight: 1},
  ]}]};
  const layout = effectiveLayout(saved, ['a', 'b'], 1);
  assert.deepEqual(paneOrder(layout), ['b', 'a']);
  assert.equal(measureGrid(layout).panes.get('b')[2], .75);
});
