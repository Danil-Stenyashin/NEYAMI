import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { SoundCloudError, soundCloudHeaders } from './soundcloud.js';

export const DESKTOP_SC = '/api/soundcloud/desktop/';
const FLOW_MS = 5 * 60_000, USE_MS = 60_000, LIMIT = 128;
const token = () => randomBytes(32).toString('base64url');
export const desktopProof = (x) => createHash('sha256').update(x).digest('base64url');
export const desktopNonce = (x) => typeof x === 'string' && /^[A-Za-z0-9_-]{43}$/.test(x);
const same = (a, b) => typeof b === 'string' && a.length === b.length &&
  Buffer.byteLength(b) === a.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const connectError = (status, text) => new SoundCloudError(status, text);
const asString = (v) => typeof v === 'string' ? v : '';
function cookies(req, key) {
  return asString(req.headers.cookie).split(';').map((x) => x.trim())
    .find((x) => x.startsWith(key + '='))?.slice(key.length+1) ?? '';
}
function headerSet(origin) {
  return { ...soundCloudHeaders(),
    'Content-Security-Policy': `default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    ...(origin.startsWith('https:') ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
  };
}
function html(res, origin, status, title, body, extra = {}) {
  res.writeHead(status, { ...headerSet(origin), ...extra, 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><title>${title}</title><main class="approve"><h1>${title}</h1>${body}</main></html>`);
}
const redirect = (res, origin, next) => {
  res.writeHead(303, { ...headerSet(origin), Location: next }); res.end();
};
const scopeName = (id) => 'sc-desktop:' + id;
const cookieName = (id) => 'neyami-sc-' + id;
const unavailableText = 'Связь с настольным NEYAMI не подтверждена. Начните заново в приложении.';
const operationKeys = new Set(['likes', 'playlists', 'likedPlaylists', 'search']);

export function createDesktopBroker({ soundCloud, origin, now = Date.now }) {
  const root = new URL(origin).origin;
  const flows = new Map(), states = new Map(), grants = new Map();
  function forgetFlow(id, f, forgetGrant = true) {
    if (flows.get(id) !== f) return;
    if (f.state) states.delete(f.state);
    flows.delete(id);
    if (forgetGrant) soundCloud.forget(scopeName(id));
  }
  function forgetGrant(key, data) {
    if (grants.get(key) !== data) return;
    grants.delete(key);
    soundCloud.forget(data.scope);
  }
  function prune() {
    const t = now();
    for (const [id, f] of flows) if ((f.readyUntil ?? f.until) <= t) forgetFlow(id, f);
    for (const [key, g] of grants) if (g.until <= t) forgetGrant(key, g);
  }
  const timer = setInterval(prune, 30_000).unref();
  const close = () => { clearInterval(timer); flows.clear(); states.clear(); grants.clear(); };
  function available(req) {
    if (!soundCloud.status(req, '').available) throw connectError(503, 'Сервер подключения SoundCloud не настроен для этого адреса.');
  }
  function checkOrigin(req) {
    available(req);
    if (req.headers.origin !== root) throw connectError(403, 'Запрос не с подтверждённого адреса.');
  }
  function checkNative(req) {
    checkOrigin(req);
    if (String(req.headers['content-type']).split(';')[0] !== 'application/json') throw connectError(415, 'Ожидается JSON.');
  }
  function readApproval(req) {
    return new Promise((resolve, reject) => {
      if (String(req.headers['content-type']).split(';')[0] !== 'application/x-www-form-urlencoded') {
        req.resume();
        return reject(connectError(415, 'Не удалось прочитать форму подтверждения.'));
      }
      const chunks = []; let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size <= 1024) chunks.push(c);
        else reject(connectError(413, 'Слишком большой запрос.'));
      });
      req.on('error', () => reject(connectError(400, 'Не удалось прочитать форму подтверждения.')));
      req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
    });
  }
  const known = (id) => desktopNonce(id) ? flows.get(id) : null;
  const noFlow = () => connectError(410, unavailableText);
  function proof(data) {
    const id = data?.flow, verifier = data?.proof, f = known(id);
    if (!f || !desktopNonce(verifier) || !same(f.challenge, desktopProof(verifier))) throw noFlow();
    return { id, f };
  }
  function grant(req, data) {
    const value = asString(req.headers.authorization);
    const cap = value.startsWith('Neyami-Desktop ') ? value.slice('Neyami-Desktop '.length) : '';
    const verifier = data?.proof;
    if (!desktopNonce(cap) || !desktopNonce(verifier)) throw noFlow();
    const key = desktopProof(cap), g = grants.get(key);
    if (!g || !same(g.challenge, desktopProof(verifier))) throw noFlow();
    return { key, g };
  }
  function secureCookie(value, id) {
    return `${cookieName(id)}=${value}; HttpOnly; SameSite=Lax; Path=/api/soundcloud; Max-Age=300${root.startsWith('https:') ? '; Secure' : ''}`;
  }
  async function handle(req, res, url, readJson, send) {
    const op = url.pathname.slice(DESKTOP_SC.length);
    const reply = (data) => send(res, 200, data, headerSet(root));
    prune();
    if (op === 'approve' && req.method === 'GET') {
      available(req);
      const id = url.searchParams.get('flow'), f = known(id);
      if (!f || f.status !== 'pending') return html(res, root, 410, 'Ссылка устарела', '<p>' + unavailableText + '</p>');
      const existing = cookies(req, cookieName(id));
      const browser = desktopNonce(existing) ? existing : token();
      return html(res, root, 200, 'Подключить SoundCloud к NEYAMI',
        `<p>Перепишите код из открытого настольного NEYAMI. Вводите код только если сами начали подключение.</p>
         <p>Приложение прочитает названия, авторов и ссылки ваших лайков и плейлистов. Пароль здесь не нужен: вход произойдёт на сайте SoundCloud.</p>
         <form method="post" action="${DESKTOP_SC}consent"><input type="hidden" name="flow" value="${id}">
         <label>Код из NEYAMI <input required name="pairing" maxlength="10" autocomplete="off" spellcheck="false"></label>
         <button>Подтвердить код</button></form>
         <p><a href="/soundcloud-privacy.html">Данные и отключение</a></p>`,
        { 'Set-Cookie': secureCookie(browser, id), 'Referrer-Policy': 'same-origin' });
    }
    if (op === 'done' && req.method === 'GET') {
      available(req);
      const ok = url.searchParams.get('result') === 'ok';
      return html(res, root, 200, ok ? 'Подключение подтверждено' : 'Подключение не завершилось',
        ok ? '<p>Переключитесь обратно в приложение NEYAMI, если оно не вышло на передний план. Эту вкладку можно закрыть.</p>'
          : '<p>Закройте эту вкладку и повторите подключение в NEYAMI.</p>');
    }
    if (op === 'consent' && req.method === 'POST') {
      checkOrigin(req);
      const form = await readApproval(req);
      prune();
      const id = form.get('flow'), f = known(id);
      if (!f || f.status !== 'pending') return html(res, root, 410, 'Ссылка устарела', '<p>' + unavailableText + '</p>');
      if (!desktopNonce(cookies(req, cookieName(id))) || form.getAll('flow').length !== 1 || form.getAll('pairing').length !== 1) {
        return html(res, root, 403, 'Не удалось подтвердить', '<p>' + unavailableText + '</p>');
      }
      const value = asString(form.get('pairing')).trim().toUpperCase();
      if (!same(f.pairing, value)) {
        if (++f.errors >= 4) forgetFlow(id, f);
        return html(res, root, 403, 'Код не подошёл',
          flows.has(id) ? `<p>Возьмите код из NEYAMI.</p><a href="${DESKTOP_SC}approve?flow=${id}">Повторить подтверждение</a>` : '<p>' + unavailableText + '</p>');
      }
      const go = soundCloud.begin(req, scopeName(id));
      const authorization = new URL(go);
      if (authorization.origin !== 'https://secure.soundcloud.com' || authorization.pathname !== '/authorize') throw noFlow();
      f.browser = cookies(req, cookieName(id));
      f.state = authorization.searchParams.get('state');
      f.status = 'browser';
      delete f.pairing;
      states.set(f.state, id);
      const safe = authorization.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
      return html(res, root, 200, 'Код подтверждён', `<p>Дальше SoundCloud попросит согласие на чтение списков.</p>
         <p><a rel="noreferrer" href="${safe}">Открыть официальный вход SoundCloud</a></p>`);
    }
    if (req.method !== 'POST') throw connectError(405, 'Метод не поддерживается.');
    checkNative(req);
    const data = await readJson(req, 4096);
    prune();
    switch (op) {
      case 'start': {
        if (flows.size >= LIMIT || grants.size >= LIMIT) throw connectError(429, 'Слишком много попыток. Попробуйте позже.');
        if (!desktopNonce(data?.challenge)) throw connectError(400, 'Не удалось создать защищённое подключение.');
        const id = token();
        const pairing = randomBytes(4).toString('hex').toUpperCase();
        flows.set(id, { challenge: data.challenge, until: now() + FLOW_MS, pairing, errors: 0, status: 'pending' });
        return reply({ flow: id, pairing, expiresIn: FLOW_MS });
      }
      case 'poll': {
        const { id, f } = proof(data);
        if (f.status !== 'ready') return reply({ status: 'pending' });
        if (grants.size >= LIMIT) throw connectError(429, 'Слишком много подключений.');
        const cap = token(), key = desktopProof(cap), scope = scopeName(id);
        const status = soundCloud.status(req, scope);
        if (!status.connected) { forgetFlow(id, f); throw noFlow(); }
        forgetFlow(id, f, false);
        grants.set(key, { scope, challenge: f.challenge, until: now() + status.expiresIn });
        return reply({ status: 'connected', capability: cap, expiresIn: status.expiresIn });
      }
      case 'cancel': {
        const { id, f } = proof(data);
        forgetFlow(id, f);
        return reply({ ok: true });
      }
      case 'items': {
        if (!operationKeys.has(data?.key) || (data.cursor != null && !desktopNonce(data.cursor))) throw connectError(400, 'Неизвестный список.');
        const { key, g } = grant(req, data);
        const out = await soundCloud.items(req, g.scope, data.key, data.cursor, data.query);
        if (grants.get(key) !== g) throw noFlow();
        return reply(out);
      }
      case 'disconnect': {
        const { key, g } = grant(req, data);
        grants.delete(key);
        return reply(await soundCloud.disconnect(req, g.scope));
      }
      case 'forget': {
        const { key, g } = grant(req, data);
        forgetGrant(key, g);
        return reply({ ok: true });
      }
      default: throw connectError(404, 'Не найдено.');
    }
  }
  async function callback(req, res, params) {
    prune();
    const id = states.get(params.get('state'));
    const f = known(id);
    if (!f) return false; // web flow uses the original session
    available(req);
    if (f.status !== 'browser' || !same(f.browser, cookies(req, cookieName(id)))) {
      html(res, root, 403, 'Браузер не подтверждён', '<p>' + unavailableText + '</p>');
      return true;
    }
    f.status = 'exchanging';
    const result = await soundCloud.callback(req, scopeName(id), params);
    if (flows.get(id) === f && f.until > now() && result === 'connected') {
      f.status = 'ready';
      f.readyUntil = Math.min(f.until, now() + USE_MS);
      return redirect(res, root, DESKTOP_SC + 'done?result=ok'), true;
    }
    forgetFlow(id, f);
    return redirect(res, root, DESKTOP_SC + 'done?result=failed'), true;
  }
  return { close, handle, callback };
}
