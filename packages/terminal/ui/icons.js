import grid from './assets/square.grid.2x2.svg?raw';
import sidebar from './assets/sidebar.left.svg?raw';

// Codepoints match the bundled Material Icons font.
const material = {
  bolt: 0xf5ca, // bolt_rounded
  chevron: 0xf82b, // keyboard_arrow_down_rounded
  chevronLeft: 0xf82c, // keyboard_arrow_left_rounded
  chevronRight: 0xf82d, // keyboard_arrow_right_rounded
  chevronUp: 0xf82e, // keyboard_arrow_up_rounded
  close: 0xf647, // close_rounded
  copy: 0xf66c, // copy_rounded
  devices: 0xf6a8, // devices_rounded
  delete: 0xf696, // delete_outline_rounded
  down: 0xf0270, // vertical_align_bottom_rounded
  folderOpen: 0xf77d, // folder_open_rounded
  folder: 0xf77e, // folder_rounded
  full: 0xf7a6, // fullscreen_rounded
  exitFull: 0xf7a5, // fullscreen_exit_rounded
  globe: 0xf00c6, // public_rounded
  menu: 0xf8b6, // menu_rounded
  monitor: 0xeefb, // brightness_auto_outlined
  moon: 0xef9f, // dark_mode_outlined
  more: 0xf8dc, // more_vert_rounded
  plus: 0xf537, // add_rounded
  paste: 0xf66f, // content_paste_rounded
  palette: 0xf24f, // palette_outlined
  restart: 0xf0106, // restart_alt_rounded
  save: 0xf334, // save_outlined
  return: 0xf832, // keyboard_return_rounded
  search: 0xf013d, // search_rounded
  settings: 0xf36e, // settings_outlined
  send: 0xf57e, // arrow_upward_rounded
  shield: 0xf379, // shield_outlined
  square: 0xf68a, // crop_square_rounded
  sun: 0xf162, // light_mode_outlined
  terminal: 0xf039c, // terminal_rounded
  tune: 0xf0258, // tune_rounded
  wifi: 0xf02bf, // wifi_rounded
};
const wifiOff = `<svg viewBox="0 0 24 24" class="wifi-off" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 8.8a16 16 0 0 1 2.6-1.7m4.1-1.5A16 16 0 0 1 22 8.8M5 12.2a11 11 0 0 1 3.5-2m5.8-.3a11 11 0 0 1 4.7 2.3m-11 3.3a6 6 0 0 1 5.5-1.4M12 19h.01M3 3l18 18"/></svg>`;
const phone = `<svg viewBox="0 0 24 24"><path fill-rule="evenodd" d="M8 2a3 3 0 0 0-3 3v14a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3V5a3 3 0 0 0-3-3H8Zm-1 3a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V5Zm3 12a1 1 0 0 0 0 2h4a1 1 0 0 0 0-2h-4Z"/></svg>`;
const sessionStar = `<svg viewBox="0 0 24 24" class="session-star" stroke="currentColor" stroke-width="2.25" stroke-linecap="round"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8m0-12.8L5.6 18.4"/></svg>`;
const assets = {grid, sidebar, phone, wifiOff, sessionStar};
const templates = new Map();

export function setIcon(element, name) {
  let icon = templates.get(name);
  if (!icon) {
    const template = document.createElement('template');
    const asset = assets[name];
    template.innerHTML = asset
      ? asset.slice(asset.indexOf('<svg'))
      : `<svg viewBox="0 0 24 24"><text class="material-icon" x="0" y="24">${String.fromCodePoint(material[name])}</text></svg>`;
    icon = template.content.firstElementChild;
    icon.querySelectorAll('[fill]').forEach(path => path.removeAttribute('fill'));
    icon.classList.add('icon');
    icon.setAttribute('aria-hidden', 'true');
    icon.setAttribute('focusable', 'false');
    templates.set(name, icon);
  }
  element.querySelector(':scope > .icon')?.remove();
  element.prepend(icon.cloneNode(true));
}

export function iconButton(name, label, action) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'icon-button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.onclick = action;
  setIcon(button, name);
  return button;
}
