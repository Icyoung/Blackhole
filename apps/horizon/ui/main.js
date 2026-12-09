import './style.css';

export function mountHorizonControls({
  $, invoke, connection, desktopMac, settingsWindow, openConnectionStatus, isClientMode, profileAddress, groupId,
  openDialog, closeDialog, openSettings, closeSettings, notifySettings,
  iconButton, folderName, status, openProfile,
}) {
  let pairingRequest;
  let relayStatusRequest;

  function renderRelayStatus(state) {
    const relay = state?.wormhole;
    const code = relay?.sessionId;
    const registered = Boolean(relay?.connected && code);
    const details = registered ? 'Wormhole connected'
      : !state ? 'Horizon status unavailable'
      : relay?.lastErrorKind === 'unauthorized' || relay?.lastErrorKind === 'relay_auth' ? 'Wormhole refused the connection'
      : relay?.lastErrorKind || code ? 'Wormhole offline'
      : relay?.enabled ? 'Connecting to Wormhole…' : 'Wormhole disabled';
    const status = $('host-relay-status');
    if (status.textContent !== details) status.textContent = details;
    $('host-session-code-row').hidden = !code;
    $('host-session-code').value = code || '';

    if (!$('host-connection-dialog').open) return;
    const url = state?.lan?.connectionAddress || profileAddress();
    const exposed = state?.lan?.bind && state.lan.bind !== '127.0.0.1';
    $('host-connection-heading').textContent = state?.hostName || 'Horizon Host';
    $('host-connection-subtitle').textContent = details;
    $('host-connection-session-row').hidden = !code;
    if ($('host-connection-session').textContent !== (code || '')) {
      $('host-connection-session').textContent = code || '';
    }
    if ($('host-connection-url').textContent !== (url || '')) {
      $('host-connection-url').textContent = url || '';
    }
    $('host-connection-url-label').textContent = exposed ? 'LAN URL' : 'Loopback URL';
    $('host-connection-caption').textContent = registered
      ? 'Enter the Session ID in Voyager, then approve the connection in Horizon.'
      : exposed ? 'Enter the LAN URL in Voyager to connect.' : 'The loopback URL is available on this computer.';
  }

  function refreshRelayStatus() {
    if (relayStatusRequest) return relayStatusRequest;
    relayStatusRequest = invoke('host_status').catch(() => null).then(state => {
      renderRelayStatus(state);
      return state;
    }).finally(() => { relayStatusRequest = undefined; });
    return relayStatusRequest;
  }

  function pollRelayStatus() {
    if ($('host-connection-dialog').open || $('host-relay-status').getClientRects().length) {
      return refreshRelayStatus();
    }
  }

  $('sidebar-connection').onclick = () => {
    if (isClientMode()) {
      $('connection-info').click();
      return;
    }
    openDialog($('host-connection-dialog'));
    refreshRelayStatus();
  };
  $('host-connection-config').onclick = () => {
    closeDialog($('host-connection-dialog'));
    openSettings('network');
  };
  for (const button of document.querySelectorAll('[data-copy]')) button.onclick = async () => {
    const field = $(button.dataset.copy);
    try {
      await navigator.clipboard.writeText(field.textContent);
      $('host-copy-status').textContent = 'Copied';
    } catch {
      const selection = document.getSelection();
      const range = document.createRange();
      range.selectNodeContents(field);
      selection.removeAllRanges();
      selection.addRange(range);
      $('host-copy-status').textContent = 'Selected. Use the copy shortcut.';
    }
  };
  async function loadSettings() {
    $('host-info').textContent = '';
    try {
      const settings = await invoke('host_settings');
      $('host-name').value = settings.hostName || '';
      $('host-lan').checked = settings.lanEnabled;
      $('host-port').value = settings.lanPort;
      $('host-relay').checked = settings.wormholeEnabled;
      $('host-relay-address').value = settings.wormholeBaseUrl;
      $('host-vpn').checked = settings.vpnEnabled;
      $('vpn-approval').hidden = await invoke('host_vpn_helper', {openSettings: false}).catch(() => null) !== 'requiresApproval';
      const current = await refreshRelayStatus();
      const canRestart = current?.tauriManaged === true;
      $('host-restart').disabled = !canRestart;
      $('host-restart-description').textContent = canRestart
        ? 'Restart the daemon to apply saved server settings.'
        : 'Restart is available when Horizon manages the daemon.';
      await Promise.all([updateBookmarks(), updatePairedDevices()]);
    } catch {
      $('host-info').textContent = 'Unable to read Horizon settings';
    }
  }

  async function saveSettings() {
    const result = await invoke('host_save_settings', {settings: {
      hostName: $('host-name').value.trim(),
      lanEnabled: $('host-lan').checked,
      lanPort: Number($('host-port').value),
      wormholeEnabled: $('host-relay').checked,
      wormholeBaseUrl: $('host-relay-address').value.trim(),
      vpnEnabled: $('host-vpn').checked,
    }});
    if (result) {
      if (settingsWindow) await notifySettings({type: 'saved'});
      else status('Host settings saved · restart Horizon daemon to apply');
    }
  }

  function settingsListRow(name, details, ...actions) {
    const row = document.createElement('li');
    const label = document.createElement('div');
    const heading = document.createElement('span');
    heading.textContent = name;
    heading.title = name;
    label.append(heading);
    if (details) {
      const description = document.createElement('small');
      description.textContent = details;
      description.title = details;
      label.append(description);
    }
    row.append(label, ...actions);
    return row;
  }

  function showSettingsList(id, rows, emptyText) {
    if (!rows.length) {
      const empty = document.createElement('li');
      empty.className = 'settings-list-empty';
      empty.textContent = emptyText;
      rows.push(empty);
    }
    $(id).replaceChildren(...rows);
  }

  function settingsDeleteButton(label, command, fields, refresh) {
    const button = iconButton('delete', label, async () => {
      button.disabled = true;
      $('host-info').textContent = '';
      try {
        await invoke(command, fields);
        await refresh();
      } catch (error) {
        $('host-info').textContent = String(error);
      } finally {
        button.disabled = false;
      }
    });
    return button;
  }

  async function updatePairedDevices() {
    const devices = await invoke('host_paired_devices');
    showSettingsList('paired-devices', devices.map(device => {
      const name = device.name || 'Voyager';
      return settingsListRow(name, null, settingsDeleteButton(
        'Forget ' + name, 'host_forget_device', {id: device.id}, updatePairedDevices,
      ));
    }), 'No paired devices');
  }

  async function updateBookmarks() {
    const folders = await invoke('host_bookmarked_folders');
    $('bookmark-actions').hidden = !desktopMac;
    showSettingsList('bookmarked-folders', folders.map(path => {
      const name = folderName(path);
      const open = iconButton('terminal', 'Open terminal in ' + path, async () => {
        try {
          if (settingsWindow) await notifySettings({type: 'openFolder', path});
          else await openFolderSession(path);
          await closeSettings();
        } catch (error) {
          $('host-info').textContent = String(error);
        }
      });
      open.disabled = !settingsWindow && !connection.connected;
      return settingsListRow(name, name === path ? null : path, open, settingsDeleteButton(
        'Remove bookmark for ' + path, 'host_forget_folder', {path}, updateBookmarks,
      ));
    }), 'No bookmarked folders');
  }

  $('allow-folder').onclick = async () => {
    try {
      const path = await invoke('host_choose_folder');
      if (path) await updateBookmarks();
    } catch (error) {
      $('host-info').textContent = String(error);
    }
  };

  function openFolderSession(path) {
    return invoke('host_open_folder_session', {path, group: groupId()});
  }

  $('host-restart').onclick = async () => {
    if (!confirm('Restart the Horizon daemon? Running programs will stop. Shell history will be saved.')) return;
    if (settingsWindow) {
      await notifySettings({type: 'restart'});
      await closeSettings();
      return;
    }
    await restartHost();
  };

  async function restartHost() {
    connection.disconnect();
    status('Restarting Horizon…');
    try {
      const address = await invoke('host_restart');
      await closeSettings();
      openProfile({mode: 'lan', address});
    } catch (error) {
      $('host-info').textContent = String(error);
      $('retry-host').hidden = false;
    }
  }

  $('vpn-approval').onclick = () => invoke('host_vpn_helper', {openSettings: true}).catch(() => {});
  $('pairing-form').onsubmit = async event => {
    event.preventDefault();
    const submitter = event.submitter ?? document.activeElement;
    closeDialog($('pairing-dialog'));
    try {
      await invoke('host_decide_pairing', {
        approve: submitter?.value === 'approve', remember: $('remember-device').checked,
        requestId: pairingRequest,
      });
    } catch {
      status('Unable to update the pairing request');
    }
  };

  async function pollPairing() {
    if (isClientMode()) return;
    const dialog = $('pairing-dialog');
    const pending = await invoke('host_pending_pairing').catch(() => null);
    if (!pending) {
      pairingRequest = undefined;
      if (dialog.hasAttribute('open')) closeDialog(dialog);
      return;
    }
    pairingRequest = pending.requestId;
    $('pairing-device').textContent = pending.deviceName || 'A Voyager device';
    if (!dialog.hasAttribute('open')) openDialog(dialog);
  }

  async function startHost() {
    $('retry-host').hidden = true;
    status('Starting Horizon…');
    try {
      openProfile({mode: 'lan', address: await invoke('host_endpoint')});
    } catch (error) {
      status(String(error));
      $('retry-host').hidden = false;
      $('connection-notice').hidden = false;
    }
  }

  $('retry-host').onclick = startHost;
  return {loadSettings, saveSettings, startHost, restartHost, pollPairing, pollRelayStatus, openFolderSession};
}
