import {iconButton} from './icons.js';
import {appendSessionTitle, renderSessionTitle} from './session-label.js';

const groupNameSegmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null;

export function renderSessionGroups(list, {
  workspace, search, connected, nativePhone, desktopWorkspace, host, active, activeGroup,
  expandedPhoneGroups, foldedGroups, selectGroup, selectSession, manage, showSidebar, redraw, createSession,
}) {
  const available = connected || workspace.panes.size > 0;
  const filter = search.trim().toLowerCase();

  function sessionLink(groupId, id, name) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-current', String(active === id));
    appendSessionTitle(button, name);
    button.onclick = () => selectSession(groupId, id);
    return button;
  }

  function sessionRow(groupId, id, name, existing) {
    const session = existing ?? document.createElement('div');
    if (!existing) {
      session.className = 'group-session';
      session.dataset.sessionId = id;
    }
    session.toggleAttribute('data-active', active === id);
    let button = existing?.querySelector('.group-session-label');
    if (button) {
      button.setAttribute('aria-current', String(active === id));
      const title = button.querySelector('.session-title');
      renderSessionTitle(title, name);
      button.title = title.textContent;
      button.onclick = () => selectSession(groupId, id);
    } else {
      button = sessionLink(groupId, id, name);
      button.className = 'group-session-label';
    }
    button.ondblclick = nativePhone ? null : () => manage('session', groupId, id);
    session.oncontextmenu = desktopWorkspace ? event => {
      event.preventDefault();
      manage('session', groupId, id);
    } : null;
    let menu = existing?.querySelector('.icon-button');
    if (menu) {
      const label = 'Manage ' + name;
      menu.title = label;
      menu.setAttribute('aria-label', label);
      menu.onclick = () => manage('session', groupId, id);
    } else {
      menu = iconButton('more', 'Manage ' + name, () => manage('session', groupId, id));
    }
    if (nativePhone) menu.disabled = !connected;
    if (!existing) session.append(button, menu);
    return session;
  }

  const previous = new Map(Array.from(list.children, item => [item.dataset.groupId, item]));
  const entries = [];
  for (const group of nativePhone && !available ? [] : workspace.groups) {
    const ids = workspace.groupSessionIds(group);
    const matchesGroup = !filter || group.name.toLowerCase().includes(filter);
    const sessionsForGroup = ids.map((id, index) => ({id, name: workspace.titleFor(id, index)}));
    const matchingSessions = matchesGroup ? sessionsForGroup
      : sessionsForGroup.filter(({name}) => name.toLowerCase().includes(filter));
    if (!matchesGroup && matchingSessions.length === 0) continue;
    const selected = group.id === activeGroup;
    const searchingSessions = !host && !matchesGroup;
    const expanded = searchingSessions || (nativePhone ? expandedPhoneGroups.has(group.id) : !foldedGroups.has(group.id));
    const item = previous.get(group.id) ?? document.createElement('section');
    item.className = 'group-item';
    item.dataset.groupId = group.id;
    item.toggleAttribute('data-active', selected);

    const choose = () => selectGroup(group.id, selected ? active : undefined);
    const avatar = item.firstElementChild ?? document.createElement('button');
    avatar.className = 'group-avatar';
    const initial = groupNameSegmenter?.segment(group.name)[Symbol.iterator]().next().value?.segment
      ?? [...group.name][0] ?? 'G';
    avatar.textContent = initial.toUpperCase();
    avatar.title = group.name;
    avatar.setAttribute('aria-label', group.name);
    avatar.setAttribute('aria-current', String(selected));
    avatar.onclick = choose;
    avatar.ondblclick = showSidebar;

    const row = document.createElement('div');
    row.className = 'group-row';
    const foldIcon = expanded ? 'folderOpen' : 'folder';
    const toggle = () => {
      const toggledGroups = nativePhone ? expandedPhoneGroups : foldedGroups;
      if (toggledGroups.has(group.id)) toggledGroups.delete(group.id);
      else toggledGroups.add(group.id);
      redraw();
      if (nativePhone) item.querySelector('.group-fold')?.focus({preventScroll: true});
    };
    const fold = iconButton(foldIcon, (expanded ? 'Collapse ' : 'Expand ') + group.name, toggle);
    fold.classList.add('group-fold');
    fold.setAttribute('aria-expanded', String(expanded));
    const label = document.createElement('button');
    label.className = 'group-select';
    label.setAttribute('aria-current', String(selected));
    label.textContent = group.name;
    label.onclick = nativePhone ? toggle : choose;
    if (nativePhone) {
      label.setAttribute('aria-expanded', String(expanded));
      label.disabled = searchingSessions;
    }
    const meta = document.createElement('span');
    meta.className = 'group-meta';
    const add = iconButton('plus', 'New session in ' + group.name, () => createSession(group.id));
    fold.disabled = searchingSessions;
    const menu = iconButton('more', 'Manage ' + group.name, () => manage('group', group.id));
    add.disabled = menu.disabled = !connected;
    if (desktopWorkspace) row.oncontextmenu = event => {
      event.preventDefault();
      manage('group', group.id);
    };
    meta.append(add, menu);
    row.append(fold, label);
    if (!desktopWorkspace) {
      const count = document.createElement('span');
      count.className = 'group-count';
      count.textContent = String(ids.length);
      row.append(count);
    }
    row.append(meta);

    const existingSessions = avatar.parentNode === item ? item.children[2] : null;
    const sessions = existingSessions ?? document.createElement('div');
    sessions.className = 'group-sessions';
    sessions.hidden = !expanded;
    const previousSessions = new Map(Array.from(sessions.children, node => [node.dataset.sessionId, node]));
    const sessionEntries = (host ? sessionsForGroup : matchingSessions)
      .map(({id, name}) => sessionRow(group.id, id, name, previousSessions.get(id)));
    sessionEntries.forEach((node, index) => {
      const current = sessions.children[index];
      if (node !== current) sessions.insertBefore(node, current ?? null);
    });
    while (sessions.children.length > sessionEntries.length) sessions.lastElementChild.remove();
    if (avatar.parentNode === item) {
      item.children[1].replaceWith(row);
    } else {
      item.append(avatar, row, sessions);
    }
    entries.push(item);
  }
  if (!entries.length) {
    const message = document.createElement('p');
    message.className = 'no-groups';
    message.textContent = nativePhone && !available ? 'Sessions appear when Horizon is connected.' : 'No matching groups or sessions';
    entries.push(message);
  }
  // Keep existing avatars attached so a click can select without interrupting a double click.
  entries.forEach((item, index) => {
    const current = list.children[index];
    if (item !== current) list.insertBefore(item, current ?? null);
  });
  while (list.children.length > entries.length) list.lastElementChild.remove();
}
