// Маленькие окна NEYAMI: вопрос, подтверждение, выбор, меню у кнопки и панели над плеером.
// Системные prompt() и confirm() не подходят: в приложении для Windows первого просто нет.
import { icon } from './icons.js';

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null));
  return node;
}

/** Окно поверх страницы. content(done) строит содержимое; done(значение) закрывает. Отмена → null. */
function modal(title, content) {
  return new Promise((resolve) => {
    let result = null;
    const dialog = el('dialog', { className: 'modal' });
    const done = (value) => { result = value; dialog.close(); };
    dialog.setAttribute('aria-label', title);
    dialog.append(el('h2', { textContent: title }), ...content(done));
    dialog.addEventListener('close', () => { dialog.remove(); resolve(result); });
    dialog.addEventListener('pointerdown', (e) => { if (e.target === dialog) done(null); }); // щелчок мимо окна
    document.body.append(dialog);
    dialog.showModal();
    dialog.querySelector('[autofocus]')?.focus();
    dialog.querySelector('input[autofocus]')?.select();
  });
}
const buttons = (done, ok) => el('div', { className: 'row end' },
  el('button', { type: 'button', className: 'ghost', textContent: 'Отмена', onclick: () => done(null) }), ok);

/** Короткий текст: название плейлиста и подобное. → строка или null */
export function askText({ title, value = '', placeholder = '', ok = 'Готово', maxLength = 100 }) {
  return modal(title, (done) => {
    const input = el('input', { type: 'text', value, placeholder, maxLength, required: true, autofocus: true, autocomplete: 'off' });
    input.setAttribute('aria-label', title);
    const form = el('form', {}, input, buttons(done, el('button', { className: 'primary', textContent: ok })));
    form.onsubmit = (e) => {
      e.preventDefault();
      if (input.value.trim()) done(input.value.trim());
    };
    return [form];
  });
}

/** Да или нет. → true / false */
export async function confirmBox({ title, text = '', ok = 'Да' }) {
  return Boolean(await modal(title, (done) => [
    text ? el('p', { className: 'muted', textContent: text }) : '',
    buttons(done, el('button', { type: 'button', className: 'primary', textContent: ok, autofocus: true, onclick: () => done(true) })),
  ]));
}

/** Один вариант из списка. options: [{ value, label }] → value или null */
export function choose({ title, text = '', options }) {
  return modal(title, (done) => [
    text ? el('p', { className: 'muted', textContent: text }) : '',
    el('div', { className: 'choices' }, ...options.map((o) => el('button', { type: 'button', textContent: o.label, onclick: () => done(o.value) }))),
    el('div', { className: 'row end' }, el('button', { type: 'button', className: 'ghost', textContent: 'Отмена', onclick: () => done(null) })),
  ]);
}

/** Справка: пары «клавиша — действие». */
export function showKeys(title, rows) {
  return modal(title, (done) => [
    el('dl', { className: 'keys-list' }, ...rows.flatMap(([key, what]) => [el('dt', {}, el('kbd', { textContent: key })), el('dd', { textContent: what })])),
    el('div', { className: 'row end' }, el('button', { type: 'button', className: 'primary', textContent: 'Понятно', autofocus: true, onclick: () => done(null) })),
  ]);
}

let openedMenu = null;
export function closeMenu({ focus = false } = {}) {
  if (!openedMenu) return;
  const { node, anchor, stop } = openedMenu;
  openedMenu = null;
  stop.abort();
  node.remove();
  anchor.setAttribute('aria-expanded', 'false');
  if (focus) anchor.focus();
}
/**
 * Меню у кнопки. items: [{ label, icon, act, href, checked, danger }], null — разделитель.
 * Повторное нажатие на ту же кнопку закрывает меню.
 */
export function openMenu(anchor, items, { title = '', reopen = false } = {}) {
  const same = openedMenu?.anchor === anchor;
  closeMenu();
  if (same && !reopen) return;
  const node = el('div', { className: 'menu' });
  node.setAttribute('role', 'menu');
  if (title) node.append(el('div', { className: 'menu-title', textContent: title }));
  for (const item of items) {
    if (!item) { node.append(el('hr')); continue; }
    const row = item.href ? el('a', { href: item.href, target: '_blank', rel: 'noopener noreferrer' }) : el('button', { type: 'button' });
    row.className = `menu-item${item.danger ? ' danger' : ''}`;
    row.setAttribute('role', 'menuitem');
    row.innerHTML = icon(item.checked ? 'check' : item.icon ?? '', 17); // только свои иконки
    row.append(el('span', { textContent: item.label }));
    row.onclick = () => { closeMenu(); item.act?.(anchor); };
    node.append(row);
  }
  document.body.append(node);
  const box = anchor.getBoundingClientRect();
  const { offsetWidth: w, offsetHeight: h } = node;
  const below = box.bottom + 6 + h <= innerHeight - 8;
  node.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, box.right - w))}px`;
  node.style.top = `${Math.max(8, below ? box.bottom + 6 : box.top - h - 6)}px`;
  const stop = new AbortController();
  const { signal } = stop;
  openedMenu = { node, anchor, stop };
  anchor.setAttribute('aria-expanded', 'true');
  const rows = [...node.querySelectorAll('.menu-item')];
  rows[0]?.focus({ preventScroll: true });
  document.addEventListener('pointerdown', (e) => { if (!node.contains(e.target) && !anchor.contains(e.target)) closeMenu(); }, { capture: true, signal });
  for (const type of ['hashchange', 'resize', 'blur']) addEventListener(type, () => closeMenu(), { signal });
  document.addEventListener('scroll', (e) => { if (!node.contains(e.target)) closeMenu(); }, { capture: true, passive: true, signal });
  document.addEventListener('keydown', (e) => {
    const at = rows.indexOf(document.activeElement);
    const go = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[e.key];
    if (go !== undefined) rows[(go + rows.length) % rows.length].focus();
    else if (e.key === 'Escape' || e.key === 'Tab') closeMenu({ focus: true });
    else return;
    e.preventDefault();
    e.stopPropagation();
  }, { capture: true, signal });
}

/** Панель над плеером: эквалайзер, очередь. Закрывается щелчком мимо и клавишей Esc. */
export function popover(button, panel, { onOpen } = {}) {
  const close = () => {
    if (panel.contains(document.activeElement)) button.focus();
    panel.hidden = true; button.setAttribute('aria-expanded', 'false');
  };
  button.addEventListener('click', (e) => {
    if (!panel.hidden) return close();
    const top = document.querySelector('#player').getBoundingClientRect().top;
    panel.style.bottom = `${innerHeight - top + 8}px`;
    panel.style.maxHeight = `${Math.max(160, top - 24)}px`;
    panel.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    onOpen?.();
    if (!e.detail) panel.querySelector('button, input, a')?.focus(); // открыли с клавиатуры
  });
  document.addEventListener('click', (e) => {
    const path = e.composedPath(); // строка могла исчезнуть из панели этим же щелчком
    if (!panel.hidden && !path.includes(panel) && !path.includes(button) && !path.some((x) => x.classList?.contains('menu'))) close();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) close(); });
  return { close, get open() { return !panel.hidden; } };
}

/** Открыто окно или меню — клавиши плеера не трогаем. */
export const busyWithUi = () => Boolean(openedMenu || document.querySelector('dialog[open]'));
