import {setIcon} from '../../../packages/terminal/ui/icons.js';

export function mountVoyagerView({$, root, nativeIOS, nativePhone, nativeIPhone, desktopWorkspace, openPhoneGroups, openRequestedGroups}) {
  if (nativeIOS) {
    root.setAttribute('data-native-ios', '');
    if (window.visualViewport) {
      const viewport = window.visualViewport;
      const updateViewport = () => {
        root.style.setProperty('--ios-viewport-height', viewport.height + 'px');
        root.style.setProperty('--ios-viewport-top', Math.max(0, viewport.offsetTop) + 'px');
        root.toggleAttribute('data-ios-keyboard', window.innerHeight - viewport.height > 100);
      };
      viewport.addEventListener('resize', updateViewport);
      viewport.addEventListener('scroll', updateViewport, {passive: true});
      window.addEventListener('resize', updateViewport);
      updateViewport();
    }
  }
  if (nativeIOS || nativePhone) {
    $('phone-groups-entry').hidden = false;
    $('groups-button').hidden = true;
    $('grid').hidden = nativePhone;
    $('close-groups').setAttribute('aria-label', 'Back to terminals');
    $('groups-dialog').append(document.querySelector('.voyager-header'));
  }
  if (!desktopWorkspace) $('groups-dialog').append($('group-navigation'));
  if (nativePhone) {
    root.setAttribute('data-native-phone', '');
    $('phone-session-title').hidden = false;
    $('phone-session-list-actions').hidden = false;
    $('phone-groups-entry').setAttribute('aria-label', 'Back to sessions');
    $('phone-groups-entry').classList.add('glass-icon-button');
    setIcon($('phone-groups-entry'), 'chevronLeft');
    const terminal = $('terminal');
    terminal.setAttribute('aria-labelledby', 'phone-session-title');
    $('phone-theme-toggle').hidden = false;
    terminal.append($('phone-groups-entry'), $('phone-theme-toggle'));
    $('groups-heading').textContent = 'Voyager';
    $('phone-connection-action').hidden = false;
    $('close-groups').hidden = true;
    $('focus-mode').hidden = true;
    $('new-compact').hidden = true;
    $('compact-row').hidden = true;
    document.querySelector('.voyager-header').hidden = true;
    $('groups-dialog').querySelector('.groups-heading').append($('settings-button'));
    openPhoneGroups();
    if (nativeIPhone) {
      const consume = () => openRequestedGroups().catch(() => {});
      window.addEventListener('voyager-open-groups', consume);
      consume();
    }
  }
}
