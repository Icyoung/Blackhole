import {setIcon} from '../../../packages/terminal/ui/icons.js';

export function mountVoyagerView({$, root, nativeIOS, phoneLayout, nativeIPhone, openPhoneGroups, openRequestedGroups}) {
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
  if (phoneLayout) {
    root.setAttribute('data-native-phone', '');
    $('groups-dialog').append($('group-navigation'));
    $('phone-groups-entry').hidden = false;
    $('grid').hidden = true;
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
    $('settings-button').hidden = false;
    $('close-groups').hidden = true;
    $('focus-mode').hidden = true;
    openPhoneGroups();
    if (nativeIPhone) {
      const consume = () => openRequestedGroups().catch(() => {});
      window.addEventListener('voyager-open-groups', consume);
      consume();
    }
  }
}
