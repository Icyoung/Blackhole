import {setIcon} from './icons.js';

const renderedTitles = new WeakMap();

const sessionTitleObserver = typeof ResizeObserver === 'function'
  ? new ResizeObserver(entries => {
    const scrollers = new Set();
    for (const {target} of entries) {
      if (target.classList.contains('session-title')) updateTitleOverflow(target);
      const scroller = target.closest('#tabs, #group-list');
      if (scroller) scrollers.add(scroller);
    }
    for (const scroller of scrollers) updateScrollFade(scroller);
  })
  : undefined;

export function renderSessionTitle(element, name) {
  if (renderedTitles.get(element) === name) return;
  renderedTitles.set(element, name);
  const marker = /^✳[\uFE0E\uFE0F]?\s+(?=\S)/u.exec(name);
  element.textContent = marker ? name.slice(marker[0].length) : name;
  if (marker) setIcon(element, 'sessionStar');
}

export function appendSessionTitle(button, name) {
  const title = document.createElement('span');
  title.className = 'session-title';
  renderSessionTitle(title, name);
  button.title = title.textContent;
  button.append(title);
}

export function updateTitleOverflow(title) {
  title.toggleAttribute('data-overflow', title.clientWidth > 0 && title.scrollWidth > title.clientWidth);
}

export function updateScrollFade(container) {
  const horizontal = container.id === 'tabs';
  const position = horizontal ? container.scrollLeft : container.scrollTop;
  const extent = horizontal ? container.scrollWidth - container.clientWidth : container.scrollHeight - container.clientHeight;
  container.toggleAttribute('data-scroll-start', position > 1);
  container.toggleAttribute('data-scroll-end', extent - position > 1);
}

export function observeSessionScroll(container) {
  const update = () => updateScrollFade(container);
  container.addEventListener('scroll', update, {passive: true});
  if (sessionTitleObserver) sessionTitleObserver.observe(container);
  else window.addEventListener('resize', update);
}

export function updateSessionRows(container, update) {
  const {scrollTop, scrollLeft} = container;
  if (sessionTitleObserver) {
    for (const title of container.querySelectorAll('.session-title')) sessionTitleObserver.unobserve(title);
  }
  update();
  container.scrollTop = scrollTop;
  container.scrollLeft = scrollLeft;
  for (const title of container.querySelectorAll('.session-title')) {
    if (sessionTitleObserver) sessionTitleObserver.observe(title);
    else updateTitleOverflow(title);
  }
  updateScrollFade(container);
}
