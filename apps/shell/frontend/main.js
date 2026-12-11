import {mountTerminalPane} from '../../../packages/terminal/ui/terminal-pane.js';
import '../../../packages/terminal/ui/style.css';
import {Frame, frame, hex, resize} from '../../../packages/terminal/transport/protocol.js';
import {TerminalConnection, DEFAULT_RELAY, connectionUrl} from '../../../packages/terminal/transport/connection.js';
import {mountTerminalTouch, shouldPage} from '../../../packages/terminal/ui/terminal-touch.js';
import {mountKeyboard} from '../../../packages/terminal/ui/keyboard.js';
import {mountVoyagerView} from '../../voyager/ui/mount-view.js';
import {WireGuard} from '../../voyager/ui/wireguard.js';
import {iconButton, setIcon} from '../../../packages/terminal/ui/icons.js';
import {appendSessionTitle, observeSessionScroll, renderSessionTitle, updateScrollFade, updateSessionRows, updateTitleOverflow} from '../../../packages/terminal/ui/session-label.js';
import {renderSessionGroups} from '../../../packages/terminal/ui/session-groups.js';
import {terminalTheme} from '../../../packages/terminal/ui/terminal-theme.js';
import {defaultQuickActions, mountQuickActions} from '../../../packages/terminal/ui/quick-actions.js';
import {createTerminalWorkspace, defaultGroupId} from '../../../packages/terminal/workspace/sessions.js';
import {automaticColumns, dropSide, effectiveLayout, equalizeGrid, fallbackLayout, measureGrid, movePane, paneOrder, resizeGrid} from '../../../packages/terminal/workspace/split-layout.js';

const $ = id => document.getElementById(id);
const invoke = window.__TAURI__?.core.invoke;
const nativeEvents = window.__TAURI__?.event;
const settingsRequest = window.__BLACKHOLE_SETTINGS_WINDOW;
const settingsWindow = Boolean(settingsRequest);
const root = document.documentElement;
const iosDevice = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const phoneDevice = navigator.userAgent.includes('iPhone') ||
  (/Android/i.test(navigator.userAgent) && /Mobile/i.test(navigator.userAgent));
const nativeIOS = !!invoke && iosDevice;
const nativeIPhone = nativeIOS && navigator.userAgent.includes('iPhone');
const nativeAndroid = !!invoke && /Android/i.test(navigator.userAgent);
const nativeAndroidPhone = nativeAndroid && /Mobile/i.test(navigator.userAgent);
const nativePhone = nativeIPhone || nativeAndroidPhone;
const phoneLayout = phoneDevice;
const desktopWorkspace = !phoneLayout;
const nativeDesktop = !!invoke && !nativeIOS && !nativeAndroid;
const desktopMac = nativeDesktop && navigator.userAgent.includes('Macintosh');
const mobileDevice = iosDevice || navigator.userAgent.includes('Android');
if (nativeIOS) {
  const viewport = document.querySelector('meta[name="viewport"]');
  viewport.content += ', minimum-scale=1, maximum-scale=1, user-scalable=no';
}
const colorScheme = matchMedia('(prefers-color-scheme: dark)');
const narrowWindow = matchMedia('(max-width: 599px)');
const workspace = createTerminalWorkspace();
const {panes, groupFor, groupSessionIds} = workspace;
const encoder = new TextEncoder();
const defaultLan = 'ws://127.0.0.1:9527/ws';
const defaults = {fontSize: mobileDevice ? 11.5 : 13, theme: 'light', quick: true, ...defaultQuickActions, command: false, keyboard: false, grid: false, sidebar: false, vpn: true};
const preferences = {...defaults, ...readStore('appearance')};
if (!Array.isArray(preferences.hiddenQuickActions)) preferences.hiddenQuickActions = defaults.hiddenQuickActions;
if (!Array.isArray(preferences.quickActionOrder)) preferences.quickActionOrder = defaults.quickActionOrder;
// Older versions saved two empty arrays for the uncustomized layout.
if (!preferences.hiddenQuickActions.length && !preferences.quickActionOrder.length) {
  Object.assign(preferences, defaultQuickActions);
}
const localKey = 'blackhole-tauri:';
const INPUT_CHUNK = 1024;
const foldedGroups = new Set();
const expandedPhoneGroups = new Set();
let active;
let selectedTabPosition;
let terminalPage;
let activeGroup = defaultGroupId;
let endpointKey;
let streamMode;
let initialSelection;
let groupInfoLoaded = false;
let host;
let hostClientMode;
let booting = true;
let phoneSessionOrigin;
let narrowSidebarExpanded = false;
let fitTask;
let vpn;
let vpnSupported = false;
let authorizedProfile;
let horizonUI;
let draggedSession;
let lastStatus = 'Disconnected';
let liveActivityConnected;
let liveActivityUpdate = Promise.resolve();
let sessionDialogTarget;
let pendingSessionRequest;
let choosingGroupDirectory = false;
let currentProfile = {mode: 'lan', address: defaultLan};
let phoneConnection;
let hostSettingsMode = 'server';
const hostSettingsSections = {server: 'general', client: 'connection'};
let themePreview;
let gridLayout;
let gridColumnCount;
let dividerDrag;
let draggedPane;
root.toggleAttribute('data-settings-window', settingsWindow);
root.toggleAttribute('data-native-android', nativeAndroid);

function readStore(key) {
  try { return JSON.parse(localStorage.getItem('blackhole-tauri:' + key)); } catch { return null; }
}

function writeStore(key, value) {
  try {
    localStorage.setItem(localKey + key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function status(message) {
  lastStatus = message;
  const connected = connection.connected;
  const pairing = message.startsWith('Waiting for Horizon approval');
  const pending = pairing || /^(Connecting|Starting|Restarting)|retrying/.test(message);
  if (nativeIPhone && (!pending || liveActivityConnected === true) && liveActivityConnected !== connected) {
    liveActivityConnected = connected;
    liveActivityUpdate = liveActivityUpdate.then(() => invoke('voyager_set_live_activity', {connected}))
      .catch(error => console.warn('Voyager Live Activity:', error));
  }
  root.dataset.connection = connected ? 'connected' : pending ? 'pending' : 'disconnected';
  const action = connected ? 'Disconnect' : pending ? 'Cancel connection' : 'Connect';
  if (phoneLayout) {
    const button = $('phone-connection-action');
    button.title = action;
    button.setAttribute('aria-label', action);
    button.setAttribute('aria-busy', String(pending));
    setIcon(button, connected || pending ? 'wifi' : 'wifiOff');
  }
  const direct = connected && (currentProfile?.mode === 'lan' || connection.throughWireGuard);
  root.toggleAttribute('data-direct', direct);
  const transport = currentProfile?.mode === 'relay' ? 'Remote' : 'LAN';
  const statusLabel = message === 'Connected through WireGuard' ? 'Direct P2P'
    : message === 'Connected' ? 'LAN Direct'
    : message === 'Disconnected' ? transport + ' · Disconnected'
    : message === 'Connected through Wormhole' ? 'Wormhole Relay' : message;
  $('status-connect').lastChild.textContent = action;
  $('save-connection').lastChild.textContent = phoneLayout ? 'Save' : connected ? 'Apply & Reconnect' : 'Connect';
  for (const id of ['new', 'empty-new', 'new-group']) $(id).disabled = !connected;
  const notice = $('connection-notice');
  if (desktopWorkspace) {
    $('rail-new-group').disabled = !connected;
    if (!host || hostClientMode) {
      const button = $('sidebar-connection');
      const label = 'Connection status · ' + statusLabel;
      button.setAttribute('aria-label', label);
      button.title = label;
      setIcon(button, connected || pending ? 'wifi' : 'wifiOff');
    }
  }
  notice.hidden = !pairing && !/unable|refused|declined|offline|protocol error/i.test(message);
  notice.toggleAttribute('data-pairing', pairing);
  $('notice-text').textContent = pairing ? 'Authorizing connection…' : message;
  $('cancel-connection').hidden = phoneLayout || !pairing;
  $('connection-summary').textContent = message;
  for (const button of $('quick-actions').querySelectorAll('[data-needs-connection]')) button.disabled = !connected;
  updateEmpty();
  updateNavigation();
}

function syncConnectFormPlacement() {
  const form = $('connect');
  const settingsOpen = settingsWindow || $('settings-dialog').hasAttribute('open');
  const isHost = host && !hostClientMode;
  const connected = connection.connected;
  const pending = root.dataset.connection === 'pending';
  const inlineDisconnected = !settingsOpen && !isHost && !booting && !connected && !pending;
  const showPhoneInline = inlineDisconnected && phoneLayout && panes.size === 0;
  const showEmptyInline = inlineDisconnected && !phoneLayout;
  const targetSlot = showPhoneInline ? $('phone-connect-slot') : showEmptyInline ? $('empty-connect-slot') : null;
  if (targetSlot) {
    if (form.parentElement !== targetSlot) targetSlot.append(form);
    form.hidden = false;
    $('inline-connect-submit').hidden = false;
    $('empty-connect-slot').hidden = !showEmptyInline;
    $('phone-connect-slot').hidden = !showPhoneInline;
  } else {
    const settingsContent = $('settings-content');
    if (form.parentElement !== settingsContent) settingsContent.insertBefore(form, $('settings-form'));
    $('inline-connect-submit').hidden = true;
    $('empty-connect-slot').hidden = true;
    $('phone-connect-slot').hidden = true;
    updateSettingsPage();
  }
  if (phoneLayout) {
    $('group-navigation').querySelector('.group-search').hidden = showPhoneInline;
    $('group-list').hidden = showPhoneInline;
    $('phone-session-list-actions').hidden = showPhoneInline;
  }
  setConnectionMode();
}

function isConnectingSkeleton() {
  const isHost = host && !hostClientMode;
  return !isHost && !connection.connected && panes.size === 0 && (root.dataset.connection === 'pending' || booting);
}

function syncTabSkeleton() {
  const tabs = $('tabs');
  const show = !phoneLayout && isConnectingSkeleton() && sessionIds().length === 0;
  root.toggleAttribute('data-connecting-skeleton', show);
  if (!show) {
    for (const node of tabs.querySelectorAll('.skeleton-tab')) node.remove();
    return;
  }
  if (tabs.querySelector('.skeleton-tab')) return;
  tabs.replaceChildren(...[
    {width: '112px', active: true},
    {width: '74px', active: false},
  ].map(({width, active}) => {
    const tab = document.createElement('div');
    tab.className = 'tab skeleton-tab';
    tab.setAttribute('aria-hidden', 'true');
    if (active) tab.setAttribute('data-active', '');
    const bar = document.createElement('span');
    bar.className = 'skeleton-bar skeleton-tab-title';
    bar.style.width = width;
    tab.append(bar);
    return tab;
  }));
}

function updateEmpty() {
  const connected = connection.connected;
  const pending = root.dataset.connection === 'pending';
  const isHost = host && !hostClientMode;
  const showSkeleton = isConnectingSkeleton();
  const showInlineConnect = !isHost && !phoneLayout && !connected && !pending && !booting;
  const empty = $('empty');
  empty.dataset.state = showSkeleton ? 'pending' : showInlineConnect ? 'disconnected' : 'default';
  empty.querySelector('.welcome-icon').hidden = showSkeleton || showInlineConnect;
  $('empty-title').hidden = showSkeleton;
  $('empty-title').textContent = isHost
    ? connected ? 'No active sessions' : 'Connecting to Horizon daemon...'
    : connected ? 'No active sessions in this group' : showInlineConnect ? 'Connect to Horizon' : 'Ready to connect';
  $('empty-subtitle').textContent = isHost
    ? connected ? 'Create a session or press ' + (desktopMac ? '⌘T' : 'Ctrl+T') + ' to open a terminal.' : 'Waiting for local daemon socket to become ready.'
    : 'Choose a connection mode to open your terminals.';
  $('empty-subtitle').hidden = !isHost && !showInlineConnect;
  $('empty-skeleton').hidden = !showSkeleton;
  $('empty-skeleton-status').textContent = lastStatus;
  $('empty-new').hidden = !isHost && !connected;
  empty.querySelector('.welcome-actions').hidden = !isHost && !connected;
  syncTabSkeleton();
  syncConnectFormPlacement();
}

const connection = new TerminalConnection({
  receive,
  status,
  authorized(profile) {
    authorizedProfile = profile;
    if (preferences.vpn) vpn?.prepare(profile);
  },
  transportChanged(throughWireGuard) {
    if (!throughWireGuard) vpn?.stop();
    for (const pane of panes.values()) pane.replay.sync(streamMode);
  },
  disconnected({temporary}) {
    closeDialog($('close-session-dialog'));
    if (sessionDialogTarget?.folderPicker) closeDialog($('sessions-dialog'));
    authorizedProfile = undefined;
    pendingSessionRequest = undefined;
    if (!temporary) vpn?.stop();
    for (const pane of panes.values()) {
      pane.replay.disconnect();
      pane.size = undefined;
    }
  },
  paired(profile) {
    if (profile.deviceKey) {
      const session = profile.code;
      if (invoke && !host) {
        invoke('voyager_save_relay_credentials', {
          relay: profile.address, deviceKey: profile.deviceKey,
          session, relayCredential: profile.relayCredential,
        }).catch(() => {});
      } else {
        const origin = new URL(profile.address).origin;
        writeStore(relayCredentialsKey(origin, session), {
          ...localRelayCredentials(origin, session),
          deviceKey: profile.deviceKey,
          ...(profile.relayCredential && {relayCredential: profile.relayCredential}),
          ...(profile.publicKey && {publicKey: profile.publicKey}),
        });
      }
    }
  },
});

window.addEventListener('online', () => connection.resume());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) connection.resume();
});

function sessionIds() {
  return workspace.sessionIds(activeGroup);
}

function titleFor(id, index = sessionIds().indexOf(id)) {
  return workspace.titleFor(id, index);
}

function chooseSession(groupId, id, focus = true) {
  activeGroup = groupId;
  if ($('groups-dialog').hasAttribute('open')) closeDialog($('groups-dialog'));
  select(id, focus);
}

function closeSession(id) {
  if (!connection.connected || !panes.has(id)) return;
  const dialog = $('close-session-dialog');
  dialog.dataset.sessionId = id;
  renderSessionTitle($('close-session-name'), titleFor(id));
  openDialog(dialog);
}

$('confirm-close-session').onclick = () => {
  const dialog = $('close-session-dialog');
  const id = dialog.dataset.sessionId;
  closeDialog(dialog);
  if (connection.connected && panes.has(id)) connection.command('close', {sessionId: id});
};

function updateNavigation() {
  const list = $('group-list');
  const connected = connection.connected;
  if (phoneLayout) $('phone-create').disabled = !connected;
  updateSessionRows(list, () => renderSessionGroups(list, {
    workspace, search: $('group-search').value, connected, pending: root.dataset.connection === 'pending' || booting,
    nativePhone: phoneLayout, desktopWorkspace, host, isHost: Boolean(host && !hostClientMode), active, activeGroup,
    expandedPhoneGroups, foldedGroups, selectGroup: chooseSession, selectSession: chooseSidebarSession,
    manage: openSessionDialog, showSidebar: () => setSidebarExpanded(true), redraw: updateNavigation,
    createSession(groupId) {
      if (phoneLayout) {
        expandedPhoneGroups.add(groupId);
        phoneSessionOrigin = {query: $('group-search').value, scrollTop: list.scrollTop};
      }
      chooseSession(groupId, undefined, false);
      requestSession('create', {groupId});
    },
  }));
}

function chooseSidebarSession(groupId, id) {
  const search = $('group-search');
  const fromSearch = search.value.trim() !== '';
  if (phoneLayout) {
    phoneSessionOrigin = {query: search.value, scrollTop: $('group-list').scrollTop};
    search.blur();
  } else if (fromSearch) search.value = '';
  chooseSession(groupId, id, !phoneLayout);
  if (fromSearch && desktopWorkspace) {
    const list = $('group-list');
    list.querySelector('.group-item[data-active] .group-session[data-active]')
      ?.scrollIntoView({block: 'nearest', inline: 'nearest'});
    updateScrollFade(list);
  }
}

function option(value, name) {
  return new Option(name, value);
}

function folderName(path) {
  return path.split('/').filter(Boolean).pop() ?? path;
}

const changedTitles = new Set();
function queueTitleUpdate(id) {
  if (workspace.sessionName(id)) return;
  if (!changedTitles.size) requestAnimationFrame(flushTitleUpdates);
  changedTitles.add(id);
}

function updateSessionRowTitle(row, buttonSelector, actionSelector, actionPrefix, name) {
  const button = row.querySelector(buttonSelector);
  const title = button.querySelector('.session-title');
  renderSessionTitle(title, name);
  button.title = title.textContent;
  updateTitleOverflow(title);
  const action = row.querySelector(actionSelector);
  if (action) {
    action.title = actionPrefix + name;
    action.setAttribute('aria-label', action.title);
  }
}

function flushTitleUpdates() {
  const ids = [...changedTitles];
  changedTitles.clear();
  const list = $('group-list');
  const tabs = $('tabs');
  const filter = $('group-search').value.trim().toLowerCase();
  let needsNavigation = false;
  let updatedTabs = false;
  for (const id of ids) {
    if (!panes.has(id)) continue;
    const group = groupFor(id) ?? workspace.groups.find(group => group.id === defaultGroupId);
    const groupIds = group ? groupSessionIds(group) : [];
    const name = titleFor(id, groupIds.indexOf(id));
    if (phoneLayout && id === active) renderSessionTitle($('phone-session-title'), name);
    if (desktopWorkspace && id === active) {
      const groupName = workspace.groups.find(group => group.id === activeGroup)?.name ?? 'Groups and sessions';
      const label = groupName + ' / ' + name;
      $('focus-session-label').textContent = label;
      $('focus-session-picker').title = label;
      $('focus-session-picker').setAttribute('aria-label', 'Choose group or session · ' + label);
    }
    if (!phoneLayout) {
      renderSessionTitle(panes.get(id).caption, name);
      const tab = tabs.querySelector('.tab[data-session-id="' + CSS.escape(id) + '"]');
      if (tab) {
        updateSessionRowTitle(tab, '.tab-label', '.tab-close', 'Close ', name);
        updatedTabs = true;
      }
    }
    const row = list.querySelector('.group-session[data-session-id="' + CSS.escape(id) + '"]');
    if (filter && group) {
      const matchesGroup = group.name.toLowerCase().includes(filter);
      const shouldShow = host
        ? matchesGroup || groupIds.some((sessionId, index) => titleFor(sessionId, index).toLowerCase().includes(filter))
        : matchesGroup || name.toLowerCase().includes(filter);
      if (Boolean(row) !== shouldShow) {
        needsNavigation = true;
        continue;
      }
    }
    if (row) updateSessionRowTitle(row, '.group-session-label', '.icon-button', 'Manage ', name);
  }
  if (needsNavigation) updateNavigation();
  if (updatedTabs) updateScrollFade(tabs);
}

function updateTabs() {
  const ids = sessionIds();
  const tabs = $('tabs');
  root.toggleAttribute('data-has-sessions', ids.length > 0);
  root.toggleAttribute('data-multiple-sessions', ids.length > 1);
  if (desktopWorkspace) {
    const groupName = workspace.groups.find(group => group.id === activeGroup)?.name ?? 'Groups and sessions';
    const label = active ? groupName + ' / ' + titleFor(active, ids.indexOf(active)) : groupName;
    $('focus-session-label').textContent = label;
    $('focus-session-picker').title = label;
    $('focus-session-picker').setAttribute('aria-label', 'Choose group or session · ' + label);
  }
  if (phoneLayout) {
    renderSessionTitle($('phone-session-title'), active ? titleFor(active, ids.indexOf(active)) : 'Terminal');
    updateNavigation();
    return;
  }
  updateSessionRows(tabs, () => {
    if (!ids.length && isConnectingSkeleton()) {
      syncTabSkeleton();
      return;
    }
    const previous = new Map(Array.from(tabs.children, tab => [tab.dataset.sessionId, tab]));
    ids.forEach((id, index) => {
      const name = titleFor(id, index);
      const tab = previous.get(id) ?? createTab(id, name);
      tab.toggleAttribute('data-active', active === id);
      tab.firstElementChild.setAttribute('aria-current', String(active === id));
      if (previous.has(id)) updateSessionRowTitle(tab, '.tab-label', '.tab-close', 'Close ', name);
      renderSessionTitle(panes.get(id).caption, name);
      const current = tabs.children[index];
      if (tab !== current) tabs.insertBefore(tab, current ?? null);
    });
    while (tabs.children.length > ids.length) tabs.lastElementChild.remove();
  });
  syncTabSkeleton();
  const position = JSON.stringify([activeGroup, active, ids.indexOf(active)]);
  if (position !== selectedTabPosition) {
    selectedTabPosition = position;
    requestAnimationFrame(() => {
      const selectedTab = tabs.querySelector('.tab[data-active]');
      if (!selectedTab || !tabs.clientWidth) return;
      const viewport = tabs.getBoundingClientRect();
      const bounds = selectedTab.getBoundingClientRect();
      if (bounds.left < viewport.left) tabs.scrollLeft -= viewport.left - bounds.left + 8;
      else if (bounds.right > viewport.right) tabs.scrollLeft += bounds.right - viewport.right + 8;
    });
  }
  updateNavigation();
}

function createTab(id, name) {
  const tab = document.createElement('div');
  tab.className = 'tab';
  tab.dataset.sessionId = id;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'tab-label';
  appendSessionTitle(button, name);
  button.onclick = () => select(id, true);
  if (!host) button.oncontextmenu = event => {
    event.preventDefault();
    openSessionDialog('session', activeGroup, id);
  };
  button.draggable = true;
  button.ondragstart = event => {
    draggedSession = id;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', id);
  };
  button.ondragover = event => {
    if (draggedSession && draggedSession !== id) event.preventDefault();
  };
  button.ondragend = () => { draggedSession = undefined; };
  button.ondrop = event => {
    if (!draggedSession || draggedSession === id) return;
    const ids = sessionIds();
    const oldIndex = ids.indexOf(draggedSession);
    const index = ids.indexOf(id);
    if (oldIndex < 0 || index < 0) return;
    event.preventDefault();
    connection.command('group_move_session', {
      sessionId: draggedSession, groupId: activeGroup, oldIndex,
      newIndex: index > oldIndex ? index + 1 : index,
    });
    draggedSession = undefined;
  };
  const close = iconButton('close', 'Close ' + name, () => closeSession(id));
  close.classList.add('tab-close');
  tab.append(button, close);
  return tab;
}

for (const id of ['tabs', 'group-list']) observeSessionScroll($(id));

$('tabs').addEventListener('wheel', event => {
  const tabs = event.currentTarget;
  if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY) || tabs.scrollWidth <= tabs.clientWidth) return;
  const scale = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
    : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? tabs.clientWidth : 1;
  const previous = tabs.scrollLeft;
  tabs.scrollLeft += event.deltaY * scale;
  if (tabs.scrollLeft !== previous) event.preventDefault();
}, {passive: false});

function gridColumns(count) {
  const terminal = $('terminal');
  return automaticColumns(count, terminal.clientWidth, terminal.clientHeight);
}

function stackGrid() {
  return !host && $('terminal').clientWidth < 600;
}

function setBounds(element, rect) {
  for (const [index, property] of ['left', 'top', 'width', 'height'].entries()) {
    element.style.setProperty('--pane-' + property, rect[index] * 100 + '%');
  }
}

function drawGrid(layout, reuseDividers = false) {
  const layer = $('grid-dividers');
  const stacked = !!layout && stackGrid();
  $('terminal').toggleAttribute('data-grid-stack', stacked);
  layer.hidden = !layout || stacked;
  if (layer.hidden) {
    layer.replaceChildren();
    if (stacked) {
      for (const [index, id] of paneOrder(layout).entries()) panes.get(id).element.style.order = index;
    }
    return;
  }
  const {panes: bounds, dividers} = measureGrid(layout);
  for (const [id, rect] of bounds) setBounds(panes.get(id).element, rect);
  if (!reuseDividers) {
    layer.replaceChildren(...dividers.map(divider => {
      const handle = document.createElement('div');
      handle.className = 'grid-divider';
      handle.tabIndex = 0;
      handle.setAttribute('role', 'separator');
      handle.setAttribute('aria-label', 'Resize terminal panes');
      handle.setAttribute('aria-orientation', divider.horizontal ? 'vertical' : 'horizontal');
      handle.toggleAttribute('data-horizontal-layout', divider.horizontal);
      handle.onpointerdown = event => {
        if (event.button !== 0 || !connection.connected || !groupInfoLoaded) return;
        event.preventDefault();
        const terminal = $('terminal');
        const bounds = layer.getBoundingClientRect();
        dividerDrag = {
          pointerId: event.pointerId, groupId: activeGroup, layout: gridLayout, divider,
          extent: (divider.horizontal ? bounds.width : bounds.height) * divider.extent,
          start: divider.horizontal ? event.clientX : event.clientY,
        };
        terminal.setPointerCapture(event.pointerId);
      };
      handle.onkeydown = event => {
        if (!connection.connected || !groupInfoLoaded) return;
        const keys = divider.horizontal ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
        if (!keys.includes(event.key)) return;
        event.preventDefault();
        commitGrid(resizeGrid(gridLayout, divider.path, divider.index, event.key === keys[0] ? -.05 : .05), {
          refocusDivider: dividers.indexOf(divider),
        });
      };
      return handle;
    }));
  }
  for (const [index, divider] of dividers.entries()) {
    const handle = layer.children[index];
    setBounds(handle, divider.rect);
    handle.setAttribute('aria-valuenow', String(Math.round(divider.position * 100)));
  }
}

function commitGrid(root, options = {}) {
  if (!connection.connected || !groupInfoLoaded || !root) return;
  const snapshot = workspace.groupLayouts[activeGroup];
  const layout = {
    schemaVersion: 2, root,
    hasUserLayout: !options.reset,
    hasCustomStructure: !options.reset && (options.custom || !!snapshot?.layout?.hasCustomStructure),
  };
  workspace.groupLayouts[activeGroup] = {...snapshot, layout};
  connection.command('group_layout_update', {groupId: activeGroup, layout, baseRevision: snapshot?.revision});
  select(active);
  if (options.refocusDivider !== undefined) $('grid-dividers').children[options.refocusDivider]?.focus();
}

const BACK_PARALLAX = 0.28;
const BACK_SCRIM = 0.14;
const phoneBackEdgeWidth = nativeAndroidPhone ? 44 : 24;

function translateX(element, x) {
  element.style.transform = 'translate3d(' + x + 'px, 0, 0)';
}

function clearBackTransition(element) {
  if (!element) return;
  element.removeAttribute('data-terminal-preview');
  element.removeAttribute('data-back-preview');
  element.removeAttribute('data-back-swiping');
  element.removeAttribute('data-back-settling');
  element.style.removeProperty('transform');
  element.style.removeProperty('transition');
  element.style.removeProperty('--back-scrim');
}

function beginTerminalPage(id, {back = false} = {}) {
  terminalPage?.cancel();
  const from = back ? document.querySelector('.workspace') : panes.get(id).element;
  const group = activeGroup;
  const ids = sessionIds();
  const index = ids.indexOf(id);
  const width = from.clientWidth;
  let preview = back ? $('groups-dialog') : undefined;
  let destination;
  let offset = 0;
  let direction = 0;
  let timer;
  let settling = false;
  let savedSearch;

  if (back && preview) {
    savedSearch = $('group-search').value;
    $('group-search').value = phoneSessionOrigin?.query ?? '';
    preview.setAttribute('data-back-preview', '');
    from.setAttribute('data-back-swiping', '');
    updateNavigation();
    $('group-list').scrollTop = phoneSessionOrigin?.scrollTop ?? 0;
    translateX(preview, -width * BACK_PARALLAX);
    preview.style.setProperty('--back-scrim', String(BACK_SCRIM));
  }

  function cancel() {
    clearTimeout(timer);
    if (back && savedSearch !== undefined) {
      $('group-search').value = savedSearch;
      savedSearch = undefined;
    }
    clearBackTransition(from);
    clearBackTransition(preview);
    if (terminalPage === page) terminalPage = undefined;
  }

  const page = {
    id, group, cancel,
    uses: sessionId => id === sessionId || destination === sessionId,
    get settling() { return settling; },
    move(distance) {
      if (terminalPage !== page || settling) return;
      if (back) {
        offset = Math.max(0, Math.min(width, distance));
        const progress = width ? offset / width : 0;
        translateX(from, offset);
        if (preview) {
          translateX(preview, -width * BACK_PARALLAX * (1 - progress));
          preview.style.setProperty('--back-scrim', String((1 - progress) * BACK_SCRIM));
        }
        return;
      }
      const nextDirection = Math.sign(distance);
      if (direction !== nextDirection) {
        clearBackTransition(preview);
        direction = nextDirection;
        destination = direction ? ids[index - direction] : undefined;
        preview = panes.get(destination)?.element;
        if (preview) {
          preview.setAttribute('data-terminal-preview', '');
          panes.get(destination).fit.fit();
        }
      }
      offset = preview ? Math.max(-width, Math.min(width, distance)) : distance * 0.22;
      translateX(from, offset);
      if (preview) translateX(preview, offset - direction * width);
    },
    finish(commit) {
      if (terminalPage !== page || settling) return;
      settling = true;
      const target = !back && commit && preview ? destination : undefined;
      const end = back && commit ? width : target ? direction * width : 0;
      const duration = matchMedia('(prefers-reduced-motion: reduce)').matches || offset === end ? 0 : 220;
      function settle() {
        if (back && commit && active === id && activeGroup === group && preview) {
          const scrollTop = $('group-list').scrollTop;
          savedSearch = undefined;
          if (terminalPage === page) terminalPage = undefined;
          openDialog(preview);
          clearBackTransition(from);
          clearBackTransition(preview);
          $('group-list').scrollTop = scrollTop;
          return;
        }
        cancel();
        if (active !== id || activeGroup !== group) return;
        const current = sessionIds();
        if (target && current[current.indexOf(id) - direction] === target) {
          select(target);
        }
      }
      if (!duration) {
        settle();
        return;
      }
      // Commit the drag position before applying the release transition.
      from.getBoundingClientRect();
      const transition = 'transform ' + duration + 'ms cubic-bezier(.22,.8,.25,1)';
      from.style.transition = transition;
      translateX(from, end);
      if (preview) {
        preview.style.transition = transition;
        if (back) {
          preview.setAttribute('data-back-settling', '');
          translateX(preview, commit ? 0 : -width * BACK_PARALLAX);
          preview.style.setProperty('--back-scrim', commit ? '0' : String(BACK_SCRIM));
        } else {
          translateX(preview, end - direction * width);
        }
      }
      timer = setTimeout(settle, duration);
    },
  };
  return terminalPage = page;
}

function mountDialogEdgeBack(dialog, {enabled, preview, onCommit}) {
  let gesture;
  let timer;
  let settling = false;

  function cleanup() {
    clearTimeout(timer);
    settling = false;
    clearBackTransition(dialog);
    clearBackTransition(gesture?.preview);
    gesture = undefined;
  }

  function finish(commit) {
    if (!gesture?.active || settling) {
      gesture = undefined;
      return;
    }
    settling = true;
    const {width, offset, preview: behind} = gesture;
    const end = commit ? width : 0;
    const duration = matchMedia('(prefers-reduced-motion: reduce)').matches || offset === end ? 0 : 220;
    function settle() {
      clearTimeout(timer);
      settling = false;
      if (commit) onCommit();
      cleanup();
    }
    if (!duration) {
      settle();
      return;
    }
    dialog.getBoundingClientRect();
    const transition = 'transform ' + duration + 'ms cubic-bezier(.22,.8,.25,1)';
    dialog.style.transition = transition;
    translateX(dialog, end);
    if (behind) {
      behind.style.transition = transition;
      behind.setAttribute('data-back-settling', '');
      translateX(behind, commit ? 0 : -width * BACK_PARALLAX);
      behind.style.setProperty('--back-scrim', commit ? '0' : String(BACK_SCRIM));
    }
    timer = setTimeout(settle, duration);
  }

  dialog.addEventListener('close', cleanup);
  dialog.addEventListener('touchstart', event => {
    if (settling || event.touches.length !== 1 || !enabled()) return;
    const finger = event.touches[0];
    if (finger.clientX > phoneBackEdgeWidth) return;
    if (event.target.closest('input, select, textarea, [data-dragging], #shown-quick-actions button, #quick-actions-preview-keys')) return;
    gesture = {
      id: finger.identifier, x: finger.clientX, y: finger.clientY,
      samples: [[finger.clientX, event.timeStamp]], width: dialog.clientWidth, offset: 0, active: false,
    };
  }, {passive: true});
  dialog.addEventListener('touchmove', event => {
    if (!gesture || settling) return;
    if (event.touches.length !== 1 || !enabled()) {
      finish(false);
      return;
    }
    const finger = Array.from(event.touches).find(item => item.identifier === gesture.id);
    if (!finger) return;
    const dx = finger.clientX - gesture.x;
    const dy = finger.clientY - gesture.y;
    if (!gesture.active) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
      if (Math.abs(dx) <= Math.abs(dy) || dx <= 0) {
        gesture = undefined;
        return;
      }
      gesture.active = true;
      gesture.preview = preview();
      dialog.setAttribute('data-back-swiping', '');
      if (gesture.preview) {
        gesture.preview.setAttribute('data-back-preview', '');
        translateX(gesture.preview, -gesture.width * BACK_PARALLAX);
        gesture.preview.style.setProperty('--back-scrim', String(BACK_SCRIM));
      }
    }
    if (event.cancelable) event.preventDefault();
    const offset = gesture.offset = Math.max(0, Math.min(gesture.width, dx));
    const progress = gesture.width ? offset / gesture.width : 0;
    translateX(dialog, offset);
    if (gesture.preview) {
      translateX(gesture.preview, -gesture.width * BACK_PARALLAX * (1 - progress));
      gesture.preview.style.setProperty('--back-scrim', String((1 - progress) * BACK_SCRIM));
    }
    gesture.samples = gesture.samples.filter(([, time]) => event.timeStamp - time <= 100);
    gesture.samples.push([finger.clientX, event.timeStamp]);
  }, {passive: false});
  dialog.addEventListener('touchend', event => {
    if (!gesture || settling) return;
    const finger = Array.from(event.changedTouches).find(item => item.identifier === gesture.id);
    if (!finger) return;
    if (!gesture.active) {
      gesture = undefined;
      return;
    }
    if (event.cancelable) event.preventDefault();
    const sample = gesture.samples.find(([, time]) => event.timeStamp - time <= 110);
    const velocity = sample ? (finger.clientX - sample[0]) / Math.max(1, event.timeStamp - sample[1]) : 0;
    const distance = finger.clientX - gesture.x;
    finish(distance > 0 && shouldPage(distance, gesture.width, velocity));
  }, {passive: false});
  dialog.addEventListener('touchcancel', () => finish(false));
}

async function copyTerminalText(text) {
  if (invoke && mobileDevice) {
    await invoke('voyager_copy_terminal_text', {text});
    return true;
  }
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  const onCopy = event => {
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  document.addEventListener('copy', onCopy, true);
  try {
    return document.execCommand('copy');
  } finally {
    document.removeEventListener('copy', onCopy, true);
  }
}

function select(id, focus = false) {
  const ids = sessionIds();
  active = ids.includes(id) ? id : ids[0];
  const terminal = $('terminal');
  const gridEnabled = !phoneLayout && preferences.grid;
  const grid = gridEnabled && ids.length > 0;
  if (terminalPage && (grid || terminalPage.id !== active || terminalPage.group !== activeGroup)) {
    terminalPage.cancel();
  }
  terminal.toggleAttribute('data-grid', grid);
  $('grid-menu').hidden = !grid || ids.length < 2 || stackGrid();
  $('grid-menu').disabled = !connection.connected || !groupInfoLoaded;
  $('grid').setAttribute('aria-pressed', String(gridEnabled));
  const gridAction = gridEnabled ? 'Switch to single view'
    : stackGrid() ? 'Switch to stacked terminals' : 'Switch to multi-window grid';
  $('grid').title = gridAction;
  $('grid').setAttribute('aria-label', gridAction);
  setIcon($('grid'), gridEnabled ? 'grid' : 'square');
  const currentLayout = workspace.groupLayouts[activeGroup]?.layout;
  gridColumnCount = gridColumns(ids.length);
  const nextLayout = grid ? effectiveLayout(currentLayout, ids, gridColumnCount) : undefined;
  const resizingThisGroup = dividerDrag?.groupId === activeGroup;
  const movingThisGroup = draggedPane?.groupId === activeGroup;
  // An acknowledgement can arrive while the next drag is already underway.
  const keepDrag = nextLayout && !stackGrid() && (resizingThisGroup || movingThisGroup) &&
    JSON.stringify(nextLayout) === JSON.stringify(gridLayout);
  gridLayout = nextLayout;
  if (!keepDrag) {
    dividerDrag = undefined;
    clearPaneDrag();
  }
  for (const [key, pane] of panes) {
    const hidden = grid ? !ids.includes(key) : key !== active;
    if (hidden && !pane.element.hidden) pane.cancelTouch?.();
    pane.element.hidden = hidden;
    pane.element.toggleAttribute('data-active', key === active);
    pane.term.options.fontSize = grid ? Math.max(preferences.fontSize - 1.5, preferences.fontSize * 0.85) : preferences.fontSize;
  }
  if (!keepDrag) drawGrid(gridLayout);
  $('empty').hidden = ids.length > 0;
  updateEmpty();
  if (endpointKey && groupInfoLoaded) writeStore('session:' + endpointKey, {id: active, group: activeGroup});
  if (focus && active) {
    const pane = panes.get(active);
    if (grid && stackGrid()) pane.element.scrollIntoView({block: 'nearest', inline: 'nearest'});
    pane.term.focus();
  }
  updateTabs();
  scheduleFit();
}

function scheduleFit() {
  if (fitTask !== undefined) return;
  fitTask = requestAnimationFrame(() => {
    fitTask = undefined;
    for (const [id, pane] of panes) {
      if (pane.element.hidden) continue;
      pane.fit.fit();
      const size = pane.term.rows + 'x' + pane.term.cols;
      if (!connection.connected || pane.size === size) continue;
      pane.size = size;
      connection.send(frame(Frame.resize, id, resize(pane.term.rows, pane.term.cols)));
    }
  });
}

function resyncPaneSize(id) {
  const pane = panes.get(id);
  if (!pane || pane.element.hidden) return;
  pane.size = undefined;
  scheduleFit();
}

function sendInput(id, data) {
  if (!connection.connected || !panes.get(id)?.replay.ready) return;
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  for (let offset = 0; offset < bytes.length; offset += INPUT_CHUNK) {
    connection.send(frame(Frame.stdin, id, bytes.subarray(offset, offset + INPUT_CHUNK)));
  }
}

function add(id) {
  if (panes.has(id)) return;
  const pane = mountTerminalPane({
    container: $('terminal-panes'), id,
    fontSize: preferences.fontSize, theme: root.dataset.theme,
    keyboard: preferences.keyboard, nativeIOS,
    onClose: () => closeSession(id),
    onFocus: () => {
      if (id !== active) select(id);
      if (host && !hostClientMode) resyncPaneSize(id);
    },
    onToggleGrid: () => { active = id; $('grid').click(); },
    onDragStart: (element, event) => {
      if (!event.isPrimary || event.button !== 0 || event.target.closest('button') ||
        gridLayout?.type !== 'split' || stackGrid() || !connection.connected || !groupInfoLoaded) return;
      draggedPane = {source: element, groupId: activeGroup, pointerId: event.pointerId, x: event.clientX, y: event.clientY};
    },
    onInput: data => sendInput(id, data),
    modifyInput: applyQuickModifiers,
    onTitleChange: queueTitleUpdate,
    onSync: fields => connection.command('sync', fields),
  });
  const {body, element, term, replay} = pane;
  panes.set(id, pane);
  if (host && !hostClientMode) {
    body.addEventListener('pointerdown', () => {
      if (body.contains(document.activeElement)) resyncPaneSize(id);
    });
  }
  if (!host && mobileDevice) {
    pane.cancelTouch = mountTerminalTouch(body, term, {
      enabled: () => id === active && !$('terminal').hasAttribute('data-grid') && !terminalPage?.settling,
      copy: copyTerminalText,
      beginPage: () => beginTerminalPage(id),
      beginBack: phoneLayout ? () => beginTerminalPage(id, {back: true}) : undefined,
      backEdgeWidth: phoneBackEdgeWidth,
    });
  }
  if (phoneLayout) {
    term.onScroll(() => {
      if (element.hidden) return;
      element.setAttribute('data-terminal-scrolling', '');
      clearTimeout(pane.scrollbarTimer);
      pane.scrollbarTimer = setTimeout(() => element.removeAttribute('data-terminal-scrolling'), 650);
    });
  }
  replay.sync(streamMode);
}

function remove(id) {
  const confirmation = $('close-session-dialog');
  if (confirmation.dataset.sessionId === id) closeDialog(confirmation);
  const pane = panes.get(id);
  if (!pane) return;
  if (terminalPage?.uses(id)) terminalPage.cancel();
  pane.cancelTouch?.();
  clearTimeout(pane.scrollbarTimer);
  pane.term.dispose();
  pane.element.remove();
  panes.delete(id);
}

function receive(message) {
  const {type, sessionId} = message;
  const requested = pendingSessionRequest !== undefined && message.requestId === pendingSessionRequest;
  if (requested && ['session_created', 'group_error', 'error'].includes(type)) pendingSessionRequest = undefined;
  if (type === 'folder_tree') {
    receiveGroupFolders(message);
    return;
  }
  if (sessionDialogTarget?.folderPicker && $('sessions-dialog').open &&
      sessionDialogTarget.createRequest && message.requestId === sessionDialogTarget.createRequest.id) {
    if (type === 'group_error') {
      sessionDialogTarget.createRequest = null;
      showGroupFolderStatus(message.message || 'Unable to create group.');
      updateCreateGroupButton();
      return;
    }
    if (type === 'session_created') closeDialog($('sessions-dialog'));
  }
  if (['vpn_config', 'endpoint_info', 'endpoint_probe_response'].includes(type)) {
    vpn?.receive(message);
    return;
  }
  if (typeof type === 'number' || type === 'session_sync') {
    const pane = panes.get(message.id ?? sessionId);
    if (pane && (type === Frame.snapshot || type === 'session_sync') && !pane.element.hidden) pane.fit.fit();
    pane?.replay.receive(message);
    return;
  }
  if (type === 'session_list' && Array.isArray(message.sessions)) {
    streamMode = message.terminalStream === 2 ? 2 : 1;
    const ids = new Set(message.sessions.filter(id => typeof id === 'string' && id));
    const closedCurrent = phoneLayout && panes.has(active) && !ids.has(active);
    for (const [id, pane] of panes) {
      if (!ids.has(id)) remove(id);
      else if (!pane.replay.ready) pane.replay.sync(streamMode);
    }
    for (const id of ids) add(id);
    const selection = ids.has(active) ? active : initialSelection?.id ?? message.activeSessionId;
    if (Array.isArray(message.groups)) {
      syncWorkspaceGroups(message, selection);
    } else {
      const group = groupFor(selection);
      if (group) activeGroup = group.id;
      select(selection);
    }
    if (typeof message.hostName === 'string' && message.hostName.trim()) {
      document.title = message.hostName;
    }
    if (closedCurrent && !$('groups-dialog').open) openPhoneGroups();
  } else if (type === 'session_created' && typeof sessionId === 'string' && streamMode) {
    add(sessionId);
    const group = groupFor(sessionId);
    if (requested && group) activeGroup = group.id;
    const selectNew = requested || (!message.requestId && sessionIds().includes(sessionId));
    select(selectNew ? sessionId : active, selectNew && !phoneLayout);
  } else if (type === 'session_closed' && typeof sessionId === 'string') {
    const closedCurrent = phoneLayout && active === sessionId;
    remove(sessionId);
    select(active);
    if (closedCurrent && !$('groups-dialog').open) openPhoneGroups();
  } else if (type === 'group_sync') {
    syncWorkspaceGroups(message, initialSelection && panes.has(initialSelection.id) ? initialSelection.id : active);
  } else if (type === 'group_error' || type === 'error') {
    if (message.requestId && !requested) return;
    status(message.code === 'session_create_failed' ? 'Horizon could not start the terminal'
      : type === 'group_error' ? 'Unable to update the terminal group' : 'The host returned a protocol error');
  } else if (type === 'host_info' && typeof message.hostName === 'string' && message.hostName.trim()) {
    document.title = message.hostName;
  }
}

function requestSession(type, fields, requestId = hex(crypto.getRandomValues(new Uint8Array(16)))) {
  if (!connection.connected) return;
  pendingSessionRequest = requestId;
  connection.command(type, {...fields, requestId});
}

function syncWorkspaceGroups(message, target) {
  workspace.syncGroups(message);
  const groupId = groupFor(target)?.id ?? initialSelection?.group ?? activeGroup;
  groupInfoLoaded = true;
  initialSelection = undefined;
  activeGroup = workspace.groups.some(group => group.id === groupId) ? groupId : workspace.groups[0].id;
  select(target);
}

function openProfile(profile) {
  currentProfile = profile;
  const key = JSON.stringify([profile.mode, profile.address, profile.mode === 'relay' ? profile.code : '']);
  if (endpointKey !== key) {
    for (const id of panes.keys()) remove(id);
    endpointKey = key;
    initialSelection = readStore('session:' + key);
    groupInfoLoaded = false;
    active = initialSelection?.id;
    activeGroup = defaultGroupId;
    workspace.resetGroups();
    streamMode = undefined;
    select(active);
  }
  connection.connect(profile);
}

function applyTheme() {
  const theme = themePreview ?? preferences.theme;
  root.dataset.theme = theme === 'system' ? colorScheme.matches ? 'dark' : 'light' : theme;
  if (nativeAndroid) {
    invoke('system_appearance', {dark: root.dataset.theme === 'dark'}).catch(() => {});
  }
  if (desktopWorkspace) setIcon($('cycle-theme'), {light: 'sun', dark: 'moon', system: 'monitor'}[theme] ?? 'sun');
  if (phoneLayout) {
    const toggle = $('phone-theme-toggle');
    const dark = root.dataset.theme === 'dark';
    const action = dark ? 'Switch to light theme' : 'Switch to dark theme';
    toggle.title = action;
    toggle.setAttribute('aria-label', action);
    setIcon(toggle, dark ? 'sun' : 'moon');
  }
  for (const {term} of panes.values()) term.options.theme = terminalTheme(root.dataset.theme);
}

function clearThemePreview() {
  if (themePreview === undefined) return;
  themePreview = undefined;
  applyTheme();
}

function updateSidebar() {
  if (!desktopWorkspace) return;
  const expanded = narrowWindow.matches ? narrowSidebarExpanded : preferences.sidebar;
  root.dataset.sidebar = expanded ? 'expanded' : 'rail';
  $('sidebar-toggle').setAttribute('aria-expanded', String(expanded));
  const action = expanded ? 'Collapse sidebar' : 'Expand sidebar';
  $('sidebar-toggle').setAttribute('aria-label', action);
  $('sidebar-toggle').title = action;
}

function applyAppearance() {
  applyTheme();
  updateSidebar();
  $('quick-actions').hidden = !mobileDevice || !preferences.quick;
  $('edit-quick-actions').hidden = host || !mobileDevice;
  quickActionControls.setLayout(preferences.hiddenQuickActions, preferences.quickActionOrder);
  $('quick-actions-setting').hidden = !mobileDevice;
  $('command').hidden = !preferences.command;
  $('keyboard').hidden = !preferences.keyboard;
  for (const {term} of panes.values()) {
    if (term.textarea) term.textarea.inputMode = preferences.keyboard ? 'none' : 'text';
  }
  select(active);
}

function setConnectionMode() {
  const relay = $('mode').value === 'relay';
  $('relay-fields').hidden = !relay;
  $('lan-address-label').hidden = relay;
  $('address').required = !relay;
  $('relay-address').required = relay;
  const inlineConnect = $('connect').parentElement !== $('settings-content');
  $('code').required = relay && (!phoneLayout || inlineConnect);
  $('code').placeholder = 'BH-…';
  $('mode-lan').setAttribute('aria-pressed', String(!relay));
  $('mode-relay').setAttribute('aria-pressed', String(relay));
}

function openDialog(dialog) {
  if (dialog.hasAttribute('open')) return;
  terminalPage?.cancel();
  panes.get(active)?.cancelTouch?.();
  if (phoneLayout) {
    if (document.activeElement?.matches('input, textarea, select, [contenteditable]')) {
      document.activeElement.blur();
    }
    const title = dialog.id === 'settings-dialog' ? $('host-page-title') : dialog.querySelector('h2');
    if (title) {
      for (const element of dialog.querySelectorAll('[autofocus]')) element.removeAttribute('autofocus');
      title.tabIndex = -1;
      title.setAttribute('autofocus', '');
    }
  }
  const initialFocus = dialog.querySelector('[autofocus]');
  if (typeof dialog.showModal === 'function') {
    dialog.showModal();
    if (initialFocus && document.activeElement !== initialFocus) initialFocus.focus({preventScroll: true});
  } else {
    dialog.setAttribute('open', '');
    dialog.dataset.fallback = '';
    dialog.setAttribute('role', 'dialog');
    (initialFocus ?? dialog.querySelector('input, select, button'))?.focus({preventScroll: true});
  }
}

function closeDialog(dialog) {
  if (!dialog.hasAttribute('open')) return;
  if (typeof dialog.close === 'function') dialog.close();
  else {
    dialog.removeAttribute('open');
    if (dialog.id === 'settings-dialog') {
      clearThemePreview();
      syncConnectFormPlacement();
    }
  }
}

function closeSettings() {
  if (settingsWindow) return invoke('close_settings_window');
  clearThemePreview();
  closeDialog($('settings-dialog'));
}

$('settings-dialog').addEventListener('close', () => {
  clearThemePreview();
  syncConnectFormPlacement();
});

function notifySettings(update) {
  return invoke('settings_window_changed', {update});
}

document.querySelectorAll('[data-close]').forEach(button => {
  button.onclick = () => {
    const dialog = button.closest('dialog');
    if (dialog.id === 'settings-dialog') return closeSettings();
    closeDialog(dialog);
  };
});
document.querySelectorAll('[data-icon]').forEach(element => setIcon(element, element.dataset.icon));
for (const dialog of document.querySelectorAll('.drawer, .status-dialog, #grid-options')) {
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) closeDialog(dialog);
  });
}

$('mode').onchange = setConnectionMode;
$('address').value = defaultLan;
$('relay-address').value = DEFAULT_RELAY;
setConnectionMode();
for (const mode of ['lan', 'relay']) $('mode-' + mode).onclick = () => {
  $('mode').value = mode;
  setConnectionMode();
};
function disconnect() {
  if (phoneLayout) {
    writeStore('connection-paused', true);
    if (nativePhone && phoneConnection && !phoneConnection.paused) {
      savePhoneConnection({...phoneConnection, paused: true})
        .catch(() => status('Unable to save the paused connection'));
    }
  }
  connection.disconnect();
  for (const id of panes.keys()) remove(id);
  closeDialog($('connection-dialog'));
  document.title = host ? 'Horizon' : 'Voyager';
  status('Disconnected');
  select(undefined);
}

function triggerConnect() {
  closeDialog($('connection-dialog'));
  if (connection.connected || root.dataset.connection === 'pending') {
    disconnect();
  } else if ($('connect').checkValidity() && ($('mode').value !== 'relay' || $('code').value.trim())) {
    $('connect').requestSubmit();
  } else {
    openSettings(host ? undefined : 'connection');
  }
}

for (const id of ['status-connect', 'phone-connection-action']) $(id).onclick = triggerConnect;
$('cancel-connection').onclick = disconnect;
function openConnectionStatus() {
  if (phoneLayout) return openSettings('connection');
  $('connection-target').textContent = currentProfile?.mode === 'relay'
    ? 'Session ' + (currentProfile.code || '—')
    : currentProfile?.address || 'Direct Local Network (LAN)';
  $('status-connect').hidden = phoneLayout;
  openDialog($('connection-dialog'));
}
$('paste-code').onclick = async () => {
  try {
    const text = await navigator.clipboard.readText();
    $('code').value = text.trim().toUpperCase();
  } catch {
    $('code').focus();
  }
};
$('connection-config').onclick = () => {
  closeDialog($('connection-dialog'));
  openSettings(host ? undefined : 'connection');
};

$('connect').onsubmit = async event => {
  event.preventDefault();
  const mode = $('mode').value;
  const profile = {
    mode,
    address: $(mode === 'relay' ? 'relay-address' : 'address').value.trim(),
    code: $('code').value.trim(),
    deviceName: $('device-name').value.trim(),
    deviceType: deviceType(),
  };
  try {
    profile.code = profile.code.toUpperCase();
    const inlineConnect = $('connect').parentElement !== $('settings-content');
    const addressOnly = phoneLayout && !inlineConnect && mode === 'relay' && !profile.code;
    connectionUrl(addressOnly ? {...profile, mode: 'lan'} : profile);
    if (phoneLayout) {
      if (nativePhone) {
        await savePhoneConnection({
          mode, code: profile.code, deviceName: profile.deviceName, paused: addressOnly,
          relayAddress: mode === 'relay' ? profile.address : phoneConnection?.relayAddress || DEFAULT_RELAY,
          lanAddress: mode === 'lan' ? profile.address : phoneConnection?.lanAddress || defaultLan,
        });
      }
      if (addressOnly) {
        disconnect();
        currentProfile = profile;
        writeStore('profile', profile);
        setProfileFields(profile);
        updateEmpty();
        $('connection-error').textContent = '';
        await closeSettings();
        return;
      }
    }
    if (profile.mode === 'relay') {
      const credentials = await loadRelayCredentials(profile);
      profile.deviceKey = credentials.deviceKey;
      profile.publicKey = credentials.publicKey;
      profile.relayCredential = credentials.relayCredential;
    }
    if (settingsWindow) await notifySettings({type: 'connect', profile});
    else applyConnectionProfile(profile);
    await closeSettings();
    $('connection-error').textContent = '';
  } catch (error) {
    $('connection-error').textContent = error instanceof Error ? error.message : String(error);
  }
};

function applyConnectionProfile(profile) {
  openProfile(profile);
  setProfileFields(profile);
  if (phoneLayout) writeStore('connection-paused', false);
  const {deviceKey, publicKey, relayCredential, ...saved} = profile;
  writeStore('profile', saved);
}

async function savePhoneConnection(settings) {
  await invoke('voyager_save_phone_connection', {settings});
  phoneConnection = settings;
}

async function loadPhoneProfile(legacy) {
  phoneConnection = await invoke('voyager_load_phone_connection');
  if (!phoneConnection && legacy?.address) {
    await savePhoneConnection({
      mode: legacy.mode, code: legacy.code || '', deviceName: legacy.deviceName || 'Voyager',
      relayAddress: legacy.mode === 'relay' ? legacy.address : DEFAULT_RELAY,
      lanAddress: legacy.mode === 'lan' ? legacy.address : defaultLan,
      paused: Boolean(readStore('connection-paused')),
    });
  }
  if (!phoneConnection) return;
  const {mode, relayAddress, lanAddress, code, deviceName} = phoneConnection;
  $('address').value = lanAddress;
  $('relay-address').value = relayAddress;
  return {mode, address: mode === 'relay' ? relayAddress : lanAddress, code, deviceName, deviceType: deviceType()};
}

function saveAppearance() {
  writeStore('appearance', preferences);
  applyAppearance();
  if (settingsWindow) return notifySettings({type: 'appearance', appearance: preferences}).catch(() => {});
}

function openPhoneGroups(query = '', scrollTop = 0) {
  $('group-search').value = query;
  openDialog($('groups-dialog'));
  updateNavigation();
  $('group-list').scrollTop = scrollTop;
}

function returnToPhoneGroups() {
  openPhoneGroups(phoneSessionOrigin?.query, phoneSessionOrigin?.scrollTop);
}

if (phoneLayout) {
  mountDialogEdgeBack($('settings-dialog'), {
    enabled: () => $('settings-dialog').hasAttribute('open') && narrowWindow.matches && !$('quick-actions-dialog').hasAttribute('open'),
    preview: () => $('groups-dialog').hasAttribute('open') ? $('groups-dialog') : undefined,
    onCommit: closeSettings,
  });
  mountDialogEdgeBack($('quick-actions-dialog'), {
    enabled: () => $('quick-actions-dialog').hasAttribute('open'),
    preview: () => $('settings-dialog').hasAttribute('open') ? $('settings-dialog') : undefined,
    onCommit: () => closeDialog($('quick-actions-dialog')),
  });
}

if (nativeAndroidPhone) {
  window.addEventListener('voyager-android-back', event => {
    const overlays = document.querySelectorAll('dialog[open]:not(#groups-dialog)');
    const top = overlays[overlays.length - 1];
    if (top) {
      event.preventDefault();
      if (top === $('settings-dialog')) closeSettings();
      else closeDialog(top);
    } else if (active && !$('groups-dialog').open) {
      event.preventDefault();
      returnToPhoneGroups();
    }
  });
}

$('focus-session-picker').onclick = () => openDialog($('groups-dialog'));
$('phone-groups-entry').onclick = () => {
  if (phoneLayout) returnToPhoneGroups();
  else openDialog($('groups-dialog'));
};
$('phone-create').onclick = () => $('new-group').click();
$('groups-dialog').addEventListener('cancel', event => {
  if (phoneLayout) event.preventDefault();
});
async function openRequestedGroups() {
  if (await invoke('voyager_take_groups_request')) openPhoneGroups();
}
$('group-search').oninput = updateNavigation;
function setSidebarExpanded(expanded) {
  if (narrowWindow.matches) {
    narrowSidebarExpanded = expanded;
    updateSidebar();
  } else {
    preferences.sidebar = expanded;
    saveAppearance();
  }
}
function onWindowWidthChange() {
  narrowSidebarExpanded = false;
  updateSidebar();
}
if (narrowWindow.addEventListener) narrowWindow.addEventListener('change', onWindowWidthChange);
else narrowWindow.addListener(onWindowWidthChange);
function cycleTheme() {
  const modes = ['light', 'dark', 'system'];
  preferences.theme = modes[(modes.indexOf(preferences.theme) + 1) % modes.length];
  saveAppearance();
}
$('phone-theme-toggle').onpointerdown = event => event.preventDefault();
$('phone-theme-toggle').onclick = () => {
  preferences.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
  saveAppearance();
};
$('focus-mode').onclick = () => {
  const focused = root.toggleAttribute('data-focus');
  const label = focused ? 'Restore terminal viewport' : 'Maximize terminal viewport';
  setIcon($('focus-mode'), focused ? 'exitFull' : 'full');
  $('focus-mode').setAttribute('aria-label', label);
  $('focus-mode').setAttribute('aria-pressed', String(focused));
  $('focus-mode').title = label;
  const dialog = $('groups-dialog');
  if (desktopWorkspace) {
    const navigation = $('group-navigation');
    closeDialog(dialog);
    dialog.toggleAttribute('data-workspace-picker', focused);
    if (focused) {
      dialog.append(navigation);
    } else {
      const sidebar = $('workspace-sidebar');
      sidebar.insertBefore(navigation, sidebar.querySelector('footer'));
    }
  } else if (nativeIOS) {
    closeDialog(dialog);
  }
};
document.addEventListener('keydown', event => {
  if (draggedPane?.started && event.key === 'Escape') {
    clearPaneDrag();
    return;
  }
  if (settingsWindow && event.key === 'Escape') {
    closeSettings();
    return;
  }
  if (!(desktopMac ? event.metaKey : event.ctrlKey) || event.altKey) return;
  const key = event.key.toLowerCase();
  const control = event.shiftKey
    ? (key === 'm' && !phoneLayout ? 'grid' : undefined)
    : (desktopWorkspace ? {b: 'sidebar-toggle', ',': 'sidebar-settings', t: 'new'}[key] : undefined);
  if (!control || document.querySelector('dialog[open]')) return;
  event.preventDefault();
  $(control).click();
});
$('new').onclick = () => requestSession('create', {groupId: activeGroup});
$('empty-new').onclick = () => $('new').click();
$('new-group').onclick = async () => {
  if (!connection.connected || choosingGroupDirectory) return;
  if (!phoneLayout) closeDialog($('groups-dialog'));
  if (host && !hostClientMode && desktopMac) {
    choosingGroupDirectory = true;
    try {
      const path = await invoke('host_choose_folder', {remember: false});
      if (!path || !connection.connected) return;
      openSessionDialog('create');
      const name = $('group-name');
      name.value = folderName(path);
      name.select();
    } catch (error) {
      status('Unable to choose folder: ' + error);
    } finally {
      choosingGroupDirectory = false;
    }
    return;
  }
  openSessionDialog('create');
};
$('grid').onclick = () => {
  if (phoneLayout) return;
  preferences.grid = !preferences.grid;
  writeStore('appearance', preferences);
  select(active, true);
};
function showGridOptions(event) {
  if ($('grid-menu').hidden || $('grid-menu').disabled) return;
  event.preventDefault();
  const bounds = $('grid-menu').getBoundingClientRect();
  $('grid-options').style.top = bounds.bottom + 4 + 'px';
  openDialog($('grid-options'));
}
$('grid').oncontextmenu = $('grid-menu').onclick = showGridOptions;
$('reset-grid').onclick = () => {
  closeDialog($('grid-options'));
  const ids = sessionIds();
  if (gridLayout) commitGrid(fallbackLayout(ids, gridColumns(ids.length)), {reset: true});
};
$('equalize-grid').onclick = () => {
  closeDialog($('grid-options'));
  if (gridLayout) commitGrid(equalizeGrid(gridLayout));
};
const terminalElement = $('terminal');
terminalElement.onpointermove = event => {
  const drag = dividerDrag;
  if (!drag || drag.pointerId !== event.pointerId || activeGroup !== drag.groupId || !gridLayout) return;
  const coordinate = drag.divider.horizontal ? event.clientX : event.clientY;
  if (Math.abs(coordinate - drag.start) < 1 && !drag.next) return;
  drag.next = resizeGrid(drag.layout, drag.divider.path, drag.divider.index, (coordinate - drag.start) / Math.max(1, drag.extent));
  drawGrid(drag.next, true);
  scheduleFit();
};
const endDividerDrag = (event, commit) => {
  const drag = dividerDrag;
  if (!drag || drag.pointerId !== event.pointerId) return;
  dividerDrag = undefined;
  if (commit && drag.next && gridLayout && activeGroup === drag.groupId) commitGrid(drag.next);
  else drawGrid(gridLayout);
};
terminalElement.onpointerup = event => endDividerDrag(event, true);
terminalElement.onpointercancel = event => endDividerDrag(event, false);

function clearPaneDrag() {
  if (!draggedPane) return;
  const {source, target, pointerId} = draggedPane;
  draggedPane = undefined;
  delete source.dataset.movingPane;
  if (target) delete target.dataset.dropSide;
  delete terminalElement.dataset.reordering;
  if (terminalElement.hasPointerCapture(pointerId)) terminalElement.releasePointerCapture(pointerId);
}

document.addEventListener('pointermove', event => {
  const drag = draggedPane;
  if (!drag || drag.pointerId !== event.pointerId) return;
  if (!drag.started) {
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return;
    drag.started = true;
    drag.source.dataset.movingPane = '';
    terminalElement.dataset.reordering = '';
    terminalElement.setPointerCapture(event.pointerId);
  }
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.pane');
  if (drag.target && target !== drag.target) delete drag.target.dataset.dropSide;
  drag.target = target && target !== drag.source && terminalElement.contains(target) ? target : undefined;
  if (drag.target) {
    drag.target.dataset.dropSide = dropSide(drag.target.getBoundingClientRect(), event.clientX, event.clientY);
  }
});

document.addEventListener('pointerup', event => {
  const drag = draggedPane;
  if (!drag || drag.pointerId !== event.pointerId) return;
  const target = drag.target?.dataset.sessionId;
  const side = drag.target?.dataset.dropSide;
  clearPaneDrag();
  if (target && gridLayout) commitGrid(movePane(gridLayout, drag.source.dataset.sessionId, target, side), {custom: true});
});

document.addEventListener('pointercancel', event => {
  if (draggedPane?.pointerId === event.pointerId) clearPaneDrag();
});
terminalElement.addEventListener('lostpointercapture', event => {
  if (event.target !== terminalElement) return;
  if (draggedPane?.pointerId === event.pointerId) clearPaneDrag();
  endDividerDrag(event, false);
});

function openSessionDialog(mode, groupId = activeGroup, sessionId = active) {
  if (!connection.connected) return;
  if (!phoneLayout) closeDialog($('groups-dialog'));
  const creating = mode === 'create';
  const folderPicker = creating && (!host || hostClientMode);
  sessionDialogTarget = {mode, groupId, sessionId, folderPicker};
  $('group-folder-picker').hidden = !folderPicker;
  $('group-folder-heading').toggleAttribute('autofocus', folderPicker);
  const form = $('sessions-form');
  form.dataset.mode = mode;
  form.querySelector('h2').textContent = {
    create: 'New group', group: 'Manage group', session: 'Manage terminal',
  }[mode];
  form.querySelector('[value="delete-group"]').disabled = groupId === defaultGroupId;
  $('session-name').value = sessionId ? (workspace.sessionName(sessionId) || '') : '';
  $('group-name').value = creating ? '' : workspace.groups.find(group => group.id === groupId)?.name ?? '';
  $('move-group').replaceChildren(...workspace.groups.map(group => option(group.id, group.name)));
  $('move-group').value = groupId;
  updateCreateGroupButton();
  openDialog($('sessions-dialog'));
  if (folderPicker) loadGroupFolders(null);
  else if (!phoneLayout && (creating || mode === 'group')) $('group-name').focus();
}

const createGroupButton = $('sessions-form').querySelector('[value="create-group"]');
const groupFolderPrompt = $('group-folder-heading').textContent;

function updateCreateGroupButton() {
  const {folderPicker, selectedFolder, createRequest} = sessionDialogTarget;
  createGroupButton.disabled = folderPicker &&
    (!selectedFolder || Boolean(createRequest) || !$('group-name').value.trim());
}

function showGroupFolderStatus(message) {
  const status = $('group-folder-status');
  status.textContent = message;
  status.hidden = !message;
}

function groupDialogRequest(kind, onTimeout) {
  const target = sessionDialogTarget;
  const request = {id: hex(crypto.getRandomValues(new Uint8Array(16)))};
  target[kind] = request;
  setTimeout(() => {
    if (sessionDialogTarget !== target || target[kind] !== request || !$('sessions-dialog').open) return;
    target[kind] = null;
    onTimeout();
  }, 8000);
  return request;
}

function loadGroupFolders(folder) {
  const target = sessionDialogTarget;
  if (target.createRequest) return;
  target.selectedFolder = null;
  const scroll = $('group-folder-scroll');
  const heading = $('group-folder-heading');
  if (scroll.contains(document.activeElement)) heading.focus();
  const up = $('group-folder-up');
  up.hidden = !folder;
  up.onclick = () => loadGroupFolders(folder.path.length
    ? {root: folder.root, path: folder.path.slice(0, -1)}
    : null);
  heading.textContent = folder ? [folderName(folder.root), ...folder.path].join(' / ') : groupFolderPrompt;
  heading.title = folder ? folder.root + folder.path.map(name => '/' + name).join('') : '';
  $('group-folder-entries').replaceChildren();
  scroll.scrollTop = 0;
  showGroupFolderStatus('Loading folders…');
  updateCreateGroupButton();
  const request = groupDialogRequest('folderRequest', () => {
    groupFolderLoadFailed(folder, 'Horizon did not respond. Check that Horizon is connected and up to date.');
  });
  request.folder = folder;
  connection.command('folder_tree', {requestId: request.id, ...(folder && {folder})});
}

function groupFolderRow(name, action, path) {
  const item = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = name;
  button.onclick = action;
  if (path && path !== name) {
    const location = document.createElement('small');
    location.textContent = path;
    button.append(location);
  }
  item.append(button);
  return item;
}

function groupFolderLoadFailed(folder, message) {
  showGroupFolderStatus(message);
  $('group-folder-entries').replaceChildren(groupFolderRow('Retry', () => loadGroupFolders(folder)));
}

function receiveGroupFolders(message) {
  const target = sessionDialogTarget;
  const request = target?.folderRequest;
  if (!request || request.id !== message.requestId || !$('sessions-dialog').open) return;
  target.folderRequest = null;
  const {folder} = request;
  if (!Array.isArray(message.entries)) {
    groupFolderLoadFailed(folder, message.error || 'Unable to load folders.');
    return;
  }
  target.selectedFolder = folder;
  const name = $('group-name');
  if (folder) {
    const suggestion = (folder.path[folder.path.length - 1] ?? folderName(folder.root)).slice(0, name.maxLength);
    if (!name.value.trim() || name.value === target.suggestedName) name.value = suggestion;
    target.suggestedName = suggestion;
  }
  const entries = message.entries.filter(entry => typeof entry?.name === 'string' &&
    (folder || typeof entry.root === 'string'));
  const rootCounts = new Map();
  if (!folder) {
    for (const {name} of entries) rootCounts.set(name, (rootCounts.get(name) ?? 0) + 1);
  }
  const rows = document.createDocumentFragment();
  for (const entry of entries) {
    const selection = folder
      ? {root: folder.root, path: [...folder.path, entry.name]}
      : {root: entry.root, path: []};
    const path = rootCounts.get(entry.name) > 1 ? entry.root : undefined;
    rows.append(groupFolderRow(entry.name, () => loadGroupFolders(selection), path));
  }
  $('group-folder-entries').replaceChildren(rows);
  showGroupFolderStatus(entries.length ? '' : folder ? 'No subfolders' : 'Allow a folder in Horizon Settings → Files, then reload.');
  if (!folder && !entries.length) {
    $('group-folder-entries').append(groupFolderRow('Reload folders', () => loadGroupFolders(null)));
  }
  updateCreateGroupButton();
}

$('group-name').addEventListener('input', updateCreateGroupButton);
$('sessions-form').onsubmit = event => {
  event.preventDefault();
  const action = event.submitter?.value || 'save';
  const {mode, groupId, sessionId} = sessionDialogTarget;
  const name = $('group-name').value.trim();
  if (mode === 'create' && sessionDialogTarget.folderPicker) {
    const {selectedFolder, createRequest} = sessionDialogTarget;
    if (!name || !selectedFolder || createRequest || !connection.connected) return;
    const request = groupDialogRequest('createRequest', () => {
      showGroupFolderStatus('Horizon did not confirm creation. Check the group list before trying again.');
      updateCreateGroupButton();
    });
    showGroupFolderStatus('Creating group…');
    updateCreateGroupButton();
    requestSession('group_create', {name, folder: selectedFolder}, request.id);
    return;
  }
  closeDialog($('sessions-dialog'));
  if (mode === 'create') {
    if (name) requestSession('group_create', {name});
    return;
  }
  switch (action) {
    case 'delete-group':
      if (mode !== 'session' && groupId !== defaultGroupId && confirm('Delete this group? Its terminals will move to Default.')) {
        connection.command('group_delete', {groupId});
      }
      break;
    case 'close-session':
      if (mode !== 'group' && sessionId) closeSession(sessionId);
      break;
    case 'save':
      if (mode !== 'group' && panes.has(sessionId)) {
        connection.command('session_rename', {sessionId, name: $('session-name').value.trim()});
        const destination = $('move-group').value;
        if (destination && destination !== groupId) connection.command('group_move_session', {sessionId, groupId: destination});
      }
      if (mode !== 'session' && name && name !== workspace.groups.find(group => group.id === groupId)?.name) {
        connection.command('group_rename', {groupId, name});
      }
  }
};

$('command').onsubmit = event => {
  event.preventDefault();
  const text = $('command-text');
  if (!active || !panes.get(active).replay.ready) return;
  if (text.value) panes.get(active).term.paste(text.value);
  sendInput(active, '\r');
  text.value = '';
  if (!phoneLayout) panes.get(active).term.focus();
};
const sendActiveInput = text => {
  if (!active) return;
  panes.get(active)?.resetInput?.();
  sendInput(active, text);
};
const pasteActiveInput = text => {
  const pane = panes.get(active);
  pane?.resetInput?.();
  pane?.term.paste(text);
};
const quickActionControls = mountQuickActions($('quick-actions'), () => panes.get(active)?.term, sendActiveInput, pasteActiveInput, {
  preview: $('quick-actions-preview-keys'),
  previewEmpty: $('quick-actions-preview-empty'),
  shown: $('shown-quick-actions'),
  shownEmpty: $('shown-quick-actions-empty'),
  hidden: $('hidden-quick-actions'),
  hiddenEmpty: $('hidden-quick-actions-empty'),
  onVisibilityChange(id, visible) {
    const hidden = new Set(preferences.hiddenQuickActions);
    if (visible) hidden.delete(id);
    else hidden.add(id);
    saveQuickActionLayout([...hidden], preferences.quickActionOrder);
  },
  onOrderChange(order) {
    saveQuickActionLayout(preferences.hiddenQuickActions, order);
  },
});
const {applyModifiers: applyQuickModifiers} = quickActionControls;

function saveQuickActionLayout(hidden, order) {
  preferences.hiddenQuickActions = hidden;
  preferences.quickActionOrder = order;
  writeStore('appearance', preferences);
  quickActionControls.setLayout(hidden, order);
}

$('edit-quick-actions').onclick = () => openDialog($('quick-actions-dialog'));
$('restore-quick-actions').onclick = () => saveQuickActionLayout(defaults.hiddenQuickActions, defaults.quickActionOrder);
mountKeyboard($('keyboard'), text => sendActiveInput(applyQuickModifiers(text)),
  () => panes.get(active)?.term.modes.applicationCursorKeysMode,
  () => panes.get(active)?.term.scrollToBottom());
function updateSettingsPage() {
  const mode = host ? hostSettingsMode : 'client';
  const client = mode === 'client';
  const section = hostSettingsSections[mode];
  const showConnection = client && section === 'connection';
  const showVpn = !host && showConnection && vpnSupported;
  if ($('connect').parentElement === $('settings-content')) $('connect').hidden = !showConnection;
  $('settings-form').hidden = showConnection && !showVpn;
  if (host) $('host-settings').hidden = client || hostClientMode;
  $('host-page-heading').hidden = false;
  $('host-page-save').hidden = showConnection;
  $('save-connection').hidden = !showConnection;
  $('voyager-vpn-setting').hidden = !showVpn;
  $('appearance-settings').hidden = section !== 'appearance';
  $('input-settings').hidden = section !== 'terminal';
  for (const button of document.querySelectorAll('[data-host-mode]')) {
    button.setAttribute('aria-pressed', String(button.dataset.hostMode === hostSettingsMode));
  }
  for (const pages of document.querySelectorAll('[data-host-pages]')) {
    pages.hidden = pages.dataset.hostPages !== mode;
    for (const button of pages.querySelectorAll('[data-host-section]')) {
      const current = !pages.hidden && button.dataset.hostSection === section;
      button.setAttribute('aria-current', String(current));
      if (current) $('host-page-title').textContent = button.querySelector('span').textContent;
    }
  }
  for (const card of document.querySelectorAll('[data-host-card]')) card.hidden = card.dataset.hostCard !== section;
  $('settings-content').scrollTop = 0;
}

for (const button of document.querySelectorAll('[data-host-mode]')) button.onclick = () => {
  hostSettingsMode = button.dataset.hostMode;
  updateSettingsPage();
};
for (const button of document.querySelectorAll('[data-host-section]')) button.onclick = () => {
  hostSettingsSections[host ? hostSettingsMode : 'client'] = button.dataset.hostSection;
  updateSettingsPage();
};
function updateThemeChoices() {
  for (const button of document.querySelectorAll('[data-theme-choice]')) button.setAttribute('aria-pressed', String(button.dataset.themeChoice === $('theme').value));
}

const fontSizeInput = $('font-size');
const fontSizeRange = $('font-size-range');
const isFontSize = value => Number.isFinite(value) && value > 0;

fontSizeInput.oninput = () => {
  if (isFontSize(fontSizeInput.valueAsNumber)) fontSizeRange.value = fontSizeInput.value;
};
fontSizeInput.onchange = () => {
  if (!isFontSize(fontSizeInput.valueAsNumber)) fontSizeInput.value = preferences.fontSize;
  fontSizeInput.oninput();
};
fontSizeRange.oninput = fontSizeRange.onclick = () => {
  fontSizeInput.value = fontSizeRange.value;
};

$('theme').onchange = () => {
  updateThemeChoices();
  themePreview = $('theme').value;
  applyTheme();
  if (settingsWindow) notifySettings({type: 'themePreview', theme: themePreview}).catch(() => {});
};
for (const button of document.querySelectorAll('[data-theme-choice]')) button.onclick = () => {
  $('theme').value = button.dataset.themeChoice;
  $('theme').onchange();
};
$('command-setting').onchange = $('keyboard-setting').onchange = $('quick-setting').onchange = () => {
  if (host && !hostClientMode) return;
  preferences.command = $('command-setting').checked;
  preferences.keyboard = $('keyboard-setting').checked;
  preferences.quick = $('quick-setting').checked;
  saveAppearance();
};
$('voyager-vpn').onchange = () => {
  preferences.vpn = $('voyager-vpn').checked;
  applyVpnPreference();
  saveAppearance();
};
function applyVpnPreference() {
  if (!preferences.vpn) vpn?.stop();
  else if (authorizedProfile) vpn?.prepare(authorizedProfile);
}
colorScheme.addEventListener?.('change', () => {
  if ((themePreview ?? preferences.theme) === 'system') applyTheme();
});
function selectSettingsPage(page) {
  if (host && page === 'network') {
    hostSettingsMode = 'server';
    hostSettingsSections.server = page;
  }
  if (!host && page === 'connection') hostSettingsSections.client = page;
  updateSettingsPage();
}

async function openSettings(page) {
  if (nativeDesktop && !settingsWindow && nativeEvents) {
    try {
      await invoke('open_settings_window', {request: {page, connected: connection.connected}});
      return;
    } catch (error) {
      status(String(error));
      return;
    }
  }
  fontSizeInput.value = preferences.fontSize;
  fontSizeRange.value = preferences.fontSize;
  $('theme').value = preferences.theme;
  updateThemeChoices();
  $('quick-setting').checked = preferences.quick;
  $('command-setting').checked = preferences.command;
  $('keyboard-setting').checked = preferences.keyboard;
  $('voyager-vpn').checked = preferences.vpn;
  if (!settingsWindow && $('connect').parentElement !== $('settings-content')) {
    $('settings-content').insertBefore($('connect'), $('settings-form'));
    $('inline-connect-submit').hidden = true;
    $('empty-connect-slot').hidden = true;
    $('phone-connect-slot').hidden = true;
    setConnectionMode();
  }
  selectSettingsPage(page);
  if (settingsWindow) {
    $('settings-dialog').setAttribute('open', '');
    $('host-page-title').focus({preventScroll: true});
  } else {
    openDialog($('settings-dialog'));
  }
  if (host && !hostClientMode) await horizonUI.loadSettings();
}
$('settings-button').onclick = () => openSettings();
$('settings-form').onsubmit = async event => {
  event.preventDefault();
  try {
    if (host && !hostClientMode) await horizonUI.saveSettings();
    if (isFontSize(fontSizeInput.valueAsNumber)) preferences.fontSize = fontSizeInput.valueAsNumber;
    preferences.theme = $('theme').value;
    themePreview = undefined;
    preferences.quick = $('quick-setting').checked;
    preferences.command = $('command-setting').checked;
    preferences.keyboard = $('keyboard-setting').checked;
    await saveAppearance();
    await closeSettings();
  } catch {
    if (host) $('host-info').textContent = 'Unable to save Horizon settings';
    else status('Unable to save settings');
  }
};

function terminalResized() {
  if (gridLayout && (gridColumnCount !== gridColumns(sessionIds().length) || $('terminal').hasAttribute('data-grid-stack') !== stackGrid())) select(active);
  else scheduleFit();
}
if ('ResizeObserver' in window) new ResizeObserver(terminalResized).observe($('terminal'));
else window.addEventListener('resize', terminalResized);
window.addEventListener('focus', () => {
  if (!host || hostClientMode || !active) return;
  const pane = panes.get(active);
  if (pane?.body.contains(document.activeElement)) resyncPaneSize(active);
});

function handleSettings({payload}) {
  switch (payload.type) {
    case 'themePreview':
      if (['light', 'dark', 'system'].includes(payload.theme)) {
        themePreview = payload.theme;
        applyTheme();
      }
      break;
    case 'closed':
      clearThemePreview();
      break;
    case 'appearance': {
      const previousVpn = preferences.vpn;
      for (const key of Object.keys(defaults)) {
        if (typeof payload.appearance?.[key] === typeof defaults[key]) preferences[key] = payload.appearance[key];
      }
      writeStore('appearance', preferences);
      applyAppearance();
      if (previousVpn !== preferences.vpn) applyVpnPreference();
      break;
    }
    case 'saved':
      status('Host settings saved · restart Horizon daemon to apply');
      break;
    case 'restart':
      horizonUI?.restartHost();
      break;
    case 'connect':
      try {
        applyConnectionProfile(payload.profile);
        if (host) hostClientMode = true;
      } catch (error) {
        status(String(error));
      }
      break;
    case 'openFolder':
      horizonUI?.openFolderSession(payload.path).catch(error => status(String(error)));
  }
}

function setProfileFields(profile) {
  if (!profile) return;
  $('mode').value = profile.mode;
  if (profile.address) $(profile.mode === 'relay' ? 'relay-address' : 'address').value = profile.address;
  $('code').value = profile.code || '';
  $('device-name').value = profile.deviceName || 'Voyager';
  setConnectionMode();
}

function applySettingsRequest({page, connected}) {
  $('save-connection').lastChild.textContent = connected ? 'Apply & Reconnect' : 'Connect';
  if (page) {
    selectSettingsPage(page);
    $('host-page-title').focus({preventScroll: true});
  }
}

async function start() {
  await document.fonts?.load('13px "JetBrains Mono"').catch(() => {});
  const name = invoke ? await invoke('product') : 'Voyager';
  host = import.meta.env.MODE === 'horizon' && name === 'Horizon';
  const hostProfile = host ? await invoke('host_client_profile') : null;
  hostClientMode = !!hostProfile;
  root.dataset.product = host ? 'horizon' : 'voyager';
  root.toggleAttribute('data-mac', desktopMac);
  root.toggleAttribute('data-desktop-workspace', desktopWorkspace);
  if (desktopWorkspace) {
    const sidebar = $('workspace-sidebar');
    sidebar.hidden = false;
    sidebar.insertBefore($('group-navigation'), sidebar.querySelector('footer'));
    $('sidebar-toggle').onclick = () => setSidebarExpanded(root.dataset.sidebar !== 'expanded');
    $('cycle-theme').onclick = cycleTheme;
    $('rail-new-group').onclick = $('new-group').onclick;
    $('sidebar-settings').onclick = () => openSettings();
    $('sidebar-connection').onclick = openConnectionStatus;
  }
  if (import.meta.env.MODE === 'horizon' && host) {
    const {mountHorizonControls} = await import('../../horizon/ui/main.js');
    horizonUI = mountHorizonControls({
      $, invoke, connection, desktopMac, settingsWindow, openConnectionStatus,
      isClientMode: () => hostClientMode, profileAddress: () => currentProfile?.address,
      groupId: () => activeGroup, openDialog, closeDialog, openSettings, closeSettings, notifySettings,
      iconButton, folderName, status, openProfile,
    });
    setInterval(horizonUI.pollRelayStatus, 1800);
    $('host-appearance-description').hidden = false;
    $('host-theme-label').hidden = false;
    document.querySelector('[data-theme-choice="system"]').lastChild.textContent = 'Auto';
    hostSettingsMode = hostClientMode ? 'client' : 'server';
  }
  else {
    mountVoyagerView({$, root, nativeIOS, phoneLayout, nativeIPhone, openPhoneGroups, openRequestedGroups});
  }
  $('host-settings-nav').hidden = false;
  if (!host && invoke) vpnSupported = await invoke('voyager_vpn_supported');
  updateSettingsPage();
  document.title = name;
  applyAppearance();
  if (settingsWindow) {
    document.title = name + ' Settings';
    setProfileFields(readStore('profile') ?? hostProfile);
    if (nativeEvents) {
      await nativeEvents.listen('settings-window-opened', ({payload}) => applySettingsRequest(payload));
    }
    await openSettings(settingsRequest.page);
    applySettingsRequest(settingsRequest);
    return;
  }
  if (nativeDesktop && nativeEvents) await nativeEvents.listen('settings-window-changed', handleSettings);
  if (host && !hostClientMode) {
    booting = false;
    $('host-settings').hidden = false;
    await horizonUI.startHost();
    setInterval(horizonUI.pollPairing, 1800);
  } else {
    if (vpnSupported) vpn = new WireGuard({invoke, connection});
    if (phoneLayout) setIcon($('save-connection'), 'save');
    const legacy = readStore('profile') ?? hostProfile;
    const saved = nativePhone ? await loadPhoneProfile(legacy) : legacy;
    let autoConnectProfile;
    if (saved) {
      currentProfile = saved;
      setProfileFields(saved);
      const paused = phoneLayout && (nativePhone ? Boolean(phoneConnection?.paused) : Boolean(readStore('connection-paused')));
      if (saved.address && !paused) {
        if (saved.mode === 'lan') autoConnectProfile = saved;
        else if (saved.code?.startsWith('BH-')) {
          const credentials = await loadRelayCredentials(saved);
          if (credentials.relayCredential) {
            autoConnectProfile = {...saved, ...credentials, deviceType: saved.deviceType ?? deviceType()};
          }
        }
      }
    }
    booting = false;
    if (autoConnectProfile) openProfile(autoConnectProfile);
    else {
      status('Disconnected');
      select(undefined);
    }
  }
}

function deviceType() {
  if (!invoke) return 'web';
  if (/Android/i.test(navigator.userAgent)) return 'android';
  if (/iPhone|iPad/i.test(navigator.userAgent)) return 'ios';
  return 'desktop';
}

function relayCredentialsKey(origin, session) {
  return 'relay-session:' + origin + ':' + session;
}

function localRelayCredentials(origin, session) {
  return readStore(relayCredentialsKey(origin, session)) ?? {};
}

async function loadRelayCredentials(profile) {
  const session = profile.code;
  if (invoke && !host) return invoke('voyager_load_relay_credentials', {relay: profile.address, session});
  return localRelayCredentials(new URL(profile.address).origin, session);
}

start().catch(() => status('Unable to start the application'));
