import { randomBytes } from 'node:crypto';
import { DESKTOP_SC, desktopNonce, desktopProof } from '../src/soundcloud-desktop.js';

const lists = new Set(['likes', 'playlists', 'likedPlaylists', 'search']);
const validLink = (value) => {
  try {
    const u = new URL(value);
    return u.origin === 'https://soundcloud.com' && !u.username && !u.password && !u.search && !u.hash ? u.href : null;
  } catch { return null; }
};
const publicEntry = (x) => typeof x?.title === 'string' && typeof x?.artist === 'string'
  ? { title: x.title.slice(0, 180), artist: x.artist.slice(0, 180), link: validLink(x.link) } : null;
const safeExpiry = (n, limit) => Number.isFinite(n) && n > 0 && n <= limit;
const failure = (status) => Object.assign(new Error('Не удалось подключиться к серверу SoundCloud.'), { status });
const authorized = (a, b) => !!a && !!b && a.id === b.id && a.sid === b.sid;

export function sanitizeBroker(value, allowDev = false) {
  try {
    const u = new URL(value);
    if (u.origin !== value || u.username || u.password || u.search || u.hash) return null;
    if (u.protocol === 'https:') return u.origin;
    if (allowDev && u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port) return u.origin;
  } catch { /* OFF */ }
  return null;
}

export function desktopSoundCloud({ brokerOrigin, allowDev, getPrincipal, openBrowser, onLinked, fetcher = globalThis.fetch, now = Date.now }) {
  const broker = sanitizeBroker(brokerOrigin, allowDev);
  let pending = null, grant = null, starting = false, last = null, closed = false;
  async function send(op, data, cap) {
    if (!broker) throw failure(503);
    const r = await fetcher(broker + DESKTOP_SC + op, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8_000),
      headers: { Origin: broker, 'Content-Type': 'application/json',
        ...(cap ? { Authorization: 'Neyami-Desktop ' + cap } : {}) },
      body: JSON.stringify(data),
    });
    if (!r.ok) throw failure(r.status);
    return r.json();
  }
  function stopPending() {
    const item = pending;
    pending = null;
    if (item) void send('cancel', { flow: item.flow, proof: item.proof }).catch(() => {});
  }
  function stopGrant() {
    const item = grant;
    grant = null;
    if (item) void send('forget', { proof: item.proof }, item.cap).catch(() => {});
  }
  function invalidate() { stopPending(); stopGrant(); last = null; }
  async function principal() {
    const p = await getPrincipal().catch(() => null);
    if (pending && !authorized(pending.user, p)) stopPending();
    if (grant && (!authorized(grant.user, p) || grant.until <= now())) stopGrant();
    if (last && !authorized(last.user, p)) last = null;
    return p;
  }
  async function tick() {
    if (closed || !broker || !(pending || grant)) return;
    const user = await principal();
    const item = pending;
    if (!item || !user || item.polling || !item.opened) return;
    if (item.until <= now()) { stopPending(); last = { user, message: 'Подключение устарело. Начните заново.' }; return; }
    item.polling = true;
    try {
      const out = await send('poll', { flow: item.flow, proof: item.proof });
      if (out.status !== 'connected' || !desktopNonce(out.capability) || !safeExpiry(out.expiresIn, 43200_000)) return;
      const after = await principal();
      if (pending !== item || closed || !authorized(after, item.user)) {
        void send('forget', { proof: item.proof }, out.capability).catch(() => {});
        return;
      }
      pending = null;
      grant = { user: item.user, proof: item.proof, cap: out.capability, until: now() + out.expiresIn };
      try { onLinked(); } catch { /* Windows may keep focus on the browser */ }
    } catch (e) {
      if (pending === item && e.status === 410) {
        pending = null; last = { user, message: 'Подключение закрыто или устарело. Начните заново.' };
      }
    } finally { item.polling = false; }
  }
  const timer = broker ? setInterval(() => { void tick(); }, 1000).unref() : null;
  async function status() {
    if (!broker || closed) return { configured: false, connected: false };
    const user = await principal();
    if (!user) return { configured: true, connected: false };
    if (pending && pending.until <= now()) stopPending();
    return {
      configured: true, connected: !!grant,
      ...(last ? { message: last.message } : {}),
      ...(pending ? { pending: true, pairing: pending.pairing, opened: pending.opened } : {}),
    };
  }
  async function begin() {
    if (!broker || closed) return { ok: false, message: 'Сервер SoundCloud не настроен.' };
    if (starting) return { ok: false, message: 'Подключение уже создаётся.' };
    starting = true;
    try {
      const user = await principal();
      if (!user || grant) return { ok: false, message: 'Сначала войдите в NEYAMI или отключите прежнее подключение.' };
      stopPending();
      last = null;
      const proof = randomBytes(32).toString('base64url');
      const out = await send('start', { challenge: desktopProof(proof) });
      if (!desktopNonce(out.flow) || !/^[0-9A-F]{8}$/.test(out.pairing) || !safeExpiry(out.expiresIn, 300_000)) throw failure(502);
      const after = await principal();
      if (closed || !authorized(user, after)) {
        void send('cancel', { flow: out.flow, proof }).catch(() => {});
        return { ok: false, message: 'Сессия NEYAMI изменилась.' };
      }
      pending = { user, proof, pairing: out.pairing, flow: out.flow, until: now() + out.expiresIn, opened: false, polling: false };
      return { ok: true, pairing: pending.pairing };
    } catch { return { ok: false, message: 'Сервер подключения SoundCloud недоступен. Локальный плеер работает как обычно.' }; }
    finally { starting = false; }
  }
  async function open() {
    const user = await principal();
    const item = pending;
    if (!item || !authorized(item.user, user) || item.until <= now()) return { ok: false, message: 'Сначала создайте новое подключение.' };
    try {
      // The untrusted renderer and the remote start response cannot supply a URL.
      const target = new URL(DESKTOP_SC + 'approve', broker);
      target.searchParams.set('flow', item.flow);
      await openBrowser(target.href);
      if (pending === item) item.opened = true;
      return { ok: true };
    } catch { return { ok: false, message: 'Не удалось открыть системный браузер.' }; }
  }
  async function items(key, cursor, query) {
    await principal();
    const item = grant;
    if (!item || !lists.has(key) || (cursor != null && !desktopNonce(cursor))) return { ok: false, status: 401, message: 'Подключите SoundCloud.' };
    try {
      const result = await send('items', { proof: item.proof, key, cursor, query }, item.cap);
      await principal();
      if (grant !== item) return { ok: false, status: 401, message: 'Сессия NEYAMI изменилась.' };
      return { ok: true, items: Array.isArray(result.items) ? result.items.slice(0, 25).map(publicEntry).filter(Boolean) : [],
        next: desktopNonce(result.next) ? result.next : null };
    } catch (e) {
      if (grant === item && [401, 410].includes(e.status)) stopGrant();
      return { ok: false, status: [401, 410].includes(e.status) ? 401 : 502, message: 'Не удалось обновить список SoundCloud.' };
    }
  }
  async function disconnect() {
    await principal();
    const item = grant;
    grant = null;
    stopPending();
    last = null;
    if (!item) return { revoked: true };
    try { return { revoked: (await send('disconnect', { proof: item.proof }, item.cap)).revoked === true }; }
    catch { void send('forget', { proof: item.proof }, item.cap).catch(() => {}); return { revoked: false }; }
  }
  async function reset() { invalidate(); return { ok: true }; }
  async function cancel() { await principal(); stopPending(); last = null; return { ok: true }; }
  function close() { closed = true; if (timer) clearInterval(timer); invalidate(); }
  return { status, begin, open, items, disconnect, cancel, reset, close, tick };
}
