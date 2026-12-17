import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const AUTH = 'https://secure.soundcloud.com';
const API = 'https://api.soundcloud.com';
export const CALLBACK = '/api/soundcloud/callback';
const FLOW_TTL = 10 * 60_000;
const GRANT_TTL = 12 * 60 * 60_000;
const TIMEOUT = 8_000;
const LIMIT = 25;
const LISTS = Object.freeze({
  search: '/tracks',
  likes: '/me/likes/tracks',
  playlists: '/me/playlists',
  likedPlaylists: '/me/likes/playlists',
});
const noCache = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

export const soundCloudHeaders = () => ({ ...noCache });
const random = () => randomBytes(32).toString('base64url');
const hash = (x) => createHash('sha256').update(x).digest('base64url');
const loopback = (x) => ['localhost', '127.0.0.1', '[::1]'].includes(x);
const localTransport = (x) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(x);
const opaque = (s) => typeof s === 'string' && /^[!-~]{1,2048}$/.test(s);
const fullText = (s, max = 180) => typeof s === 'string' ? s.slice(0, max) : '';
const guardedEqual = (a, b) => typeof b === 'string' && a.length === b.length &&
  Buffer.byteLength(b, 'utf8') === a.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export class SoundCloudError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function readSoundCloudEnv(env = process.env) {
  return {
    id: env.SOUNDCLOUD_CLIENT_ID,
    secret: env.SOUNDCLOUD_CLIENT_SECRET,
    redirect: env.SOUNDCLOUD_REDIRECT_URI,
  };
}

function redirectUrl({ id, secret, redirect }) {
  if (!opaque(id) || !opaque(secret)) return null;
  try {
    const u = new URL(redirect);
    if (u.username || u.password || u.search || u.hash || u.pathname !== CALLBACK) return null;
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback(u.hostname))) return null;
    return u.href === redirect ? u : null;
  } catch { return null; }
}

function scLink(input, playlist) {
  try {
    const u = new URL(input);
    if (u.origin !== 'https://soundcloud.com' || u.username || u.password) return null;
    const pattern = playlist ? /^\/[\w-]+\/sets\/[\w-]+\/?$/ : /^\/[\w-]+\/[\w-]+\/?$/;
    return pattern.test(u.pathname) ? u.origin + u.pathname : null;
  } catch { return null; }
}

function itemSummary(raw, key) {
  const x = raw?.track ?? raw?.playlist ?? raw;
  if (!x || typeof x !== 'object') return null;
  const title = fullText(x.title).trim();
  const artist = fullText(x.user?.username ?? x.user?.full_name).trim();
  if (!title || !artist) return null;
  return { title, artist, link: scLink(x.permalink_url, key === 'playlists' || key === 'likedPlaylists') };
}

function nextPage(candidate, key) {
  if (!candidate) return null;
  try {
    const u = new URL(candidate);
    if (u.origin !== API || u.username || u.password || u.hash || u.href.length > 2048) return null;
    if (key === 'search' && u.pathname !== '/tracks') return null;
    if (u.pathname !== LISTS[key] &&
        !(key === 'likes' ? /^\/users\/[a-zA-Z0-9:-]+\/likes\/tracks$/ :
          (key === 'playlists' ? /^\/(?:playlists|users\/[a-zA-Z0-9:-]+\/playlists)$/ : /^\/users\/[a-zA-Z0-9:-]+\/likes\/playlists$/)).test(u.pathname)) return null;
    if ([...u.searchParams.keys()].some((k) => /token|secret|callback|redirect/i.test(k))) return null;
    return u.href;
  } catch { return null; }
}

export function createSoundCloud(config = {}, { fetcher = globalThis.fetch, now = Date.now } = {}) {
  const redirect = redirectUrl(config);
  const pending = new Map(), grants = new Map();
  function prune() {
    const t = now();
    for (const [k, item] of pending) if (item.expiry <= t) pending.delete(k);
    for (const [k, item] of grants) if (item.expiry <= t) grants.delete(k);
  }
  const timer = redirect ? setInterval(prune, 60_000).unref() : null;

  function available(req) {
    if (!redirect || req.headers.host !== redirect.host) return false;
    const local = localTransport(req.socket.remoteAddress);
    if (redirect.protocol === 'http:') return local;
    // In production terminate HTTPS at a loopback reverse proxy with an overwritten
    // Host and X-Forwarded-Proto, not on an untrusted public Node port.
    return Boolean(req.socket.encrypted || (local && req.headers['x-forwarded-proto'] === 'https'));
  }

  function assertOrigin(req, mutates = false) {
    if (!available(req)) throw new SoundCloudError(503, 'SoundCloud доступен только на настроенном адресе NEYAMI.');
    if (mutates && req.headers.origin !== redirect.origin) throw new SoundCloudError(403, 'Запрос не со страницы NEYAMI.');
  }

  async function remote(url, options = {}) {
    try {
      return await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT) });
    } catch { throw new SoundCloudError(502, 'SoundCloud временно недоступен.'); }
  }

  async function exchange(fields) {
    const response = await remote(AUTH + '/oauth/token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: config.id, client_secret: config.secret, ...fields }),
    });
    if (!response.ok) throw new SoundCloudError(response.status === 429 ? 429 : 502, 'SoundCloud не подтвердил подключение.');
    const data = await response.json().catch(() => null);
    if (!opaque(data?.access_token) || !opaque(data?.refresh_token) ||
        !Number.isFinite(data?.expires_in) || data.expires_in <= 0) {
      throw new SoundCloudError(502, 'Не удалось прочитать ответ SoundCloud.');
    }
    return {
      access: data.access_token, refresh: data.refresh_token,
      renewAt: now() + Math.max(0, Math.min(24 * 3600, data.expires_in) - 30) * 1000,
    };
  }

  function status(req, sid) {
    prune();
    const eligible = available(req);
    const entry = eligible ? grants.get(sid) : null;
    return { configured: Boolean(redirect), available: eligible, connected: Boolean(entry),
      ...(!eligible && redirect ? { origin: redirect.origin } : {}),
      ...(!redirect && (config.id || config.secret || config.redirect) ? { invalidConfig: true } : {}),
      ...(entry ? { expiresIn: Math.max(0, entry.expiry - now()) } : {}) };
  }

  function begin(req, sid) {
    assertOrigin(req, true);
    prune();
    if (grants.has(sid)) throw new SoundCloudError(409, 'Сначала отключите прежнее подключение.');
    if (pending.size >= 256 && !pending.has(sid)) throw new SoundCloudError(429, 'Слишком много попыток. Попробуйте позже.');
    const verifier = random(), state = random();
    pending.set(sid, { verifier, state, expiry: now() + FLOW_TTL, used: false });
    const authorization = new URL(AUTH + '/authorize');
    authorization.search = new URLSearchParams({ response_type: 'code', client_id: config.id, redirect_uri: redirect.href,
      code_challenge_method: 'S256', code_challenge: hash(verifier), state });
    return authorization.href;
  }

  async function callback(req, sid, query) {
    assertOrigin(req);
    prune();
    const flow = pending.get(sid);
    if (!flow || flow.used || !guardedEqual(flow.state, query.get('state'))) return 'expired';
    flow.used = true; // consumed before I/O, so a replay cannot exchange twice
    const code = query.get('code');
    try {
      if (query.has('error') || !opaque(code)) return 'denied';
      if (grants.size >= 256 && !grants.has(sid)) return 'unavailable';
      const token = await exchange({ grant_type: 'authorization_code', code, code_verifier: flow.verifier, redirect_uri: redirect.href });
      if (pending.get(sid) !== flow || flow.expiry <= now()) return 'expired';
      grants.set(sid, { ...token, expiry: now() + GRANT_TTL, cursors: new Map() });
      return 'connected';
    } catch { return 'unavailable'; }
    finally { if (pending.get(sid) === flow) pending.delete(sid); }
  }

  async function accessFor(sid, entry) {
    if (!entry || entry.expiry <= now()) throw new SoundCloudError(401, 'Подключите SoundCloud снова.');
    if (entry.renewAt > now()) return entry.access;
    if (!entry.refreshing) {
      entry.refreshing = exchange({ grant_type: 'refresh_token', refresh_token: entry.refresh }).then((active) => {
        Object.assign(entry, active);
        return entry.access;
      }).catch(() => {
        if (grants.get(sid) === entry) grants.delete(sid);
        throw new SoundCloudError(401, 'Сессия SoundCloud истекла. Подключитесь снова.');
      }).finally(() => { delete entry.refreshing; });
    }
    return entry.refreshing;
  }

  async function items(req, sid, key, cursor, query) {
    assertOrigin(req);
    prune();
    if (!Object.hasOwn(LISTS, key)) throw new SoundCloudError(400, 'Неизвестный список.');
    const entry = grants.get(sid);
    if (!entry) throw new SoundCloudError(401, 'Подключите SoundCloud.');
    let dest;
    if (cursor) {
      const current = entry.cursors.get(cursor);
      if (!current || current.key !== key) throw new SoundCloudError(400, 'Обновите список SoundCloud.');
      dest = current.url;
    } else {
      dest = new URL(API + LISTS[key]);
      dest.search = new URLSearchParams({ limit: String(LIMIT), linked_partitioning: 'true', ...(key === 'playlists' ? { show_tracks: 'false' } : {}) });
      if (key === 'search') {
        if (typeof query !== 'string' || !query.trim() || query.length > 150) throw new SoundCloudError(400, 'Запрос должен содержать от 1 до 150 символов.');
        dest.searchParams.set('q', query.trim());
      }
      for (const [id, c] of entry.cursors) if (c.key === key) entry.cursors.delete(id);
    }
    const token = await accessFor(sid, entry);
    if (grants.get(sid) !== entry) throw new SoundCloudError(401, 'Подключите SoundCloud.');
    const response = await remote(dest, { headers: { Accept: 'application/json', Authorization: 'OAuth ' + token } });
    if (grants.get(sid) !== entry) throw new SoundCloudError(401, 'Подключите SoundCloud.');
    if (!response.ok) {
      if (response.status === 401) {
        grants.delete(sid);
        throw new SoundCloudError(401, 'Сессия SoundCloud истекла. Подключитесь снова.');
      }
      throw new SoundCloudError(response.status === 429 ? 429 : 502, 'Не удалось загрузить список SoundCloud.');
    }
    const data = await response.json().catch(() => null);
    if (grants.get(sid) !== entry) throw new SoundCloudError(401, 'Подключите SoundCloud.');
    const collection = Array.isArray(data) ? data : data?.collection;
    if (!Array.isArray(collection)) throw new SoundCloudError(502, 'SoundCloud вернул неизвестный формат списка.');
    if (cursor) entry.cursors.delete(cursor);
    const safeNext = nextPage(data?.next_href, key);
    let next = null;
    if (safeNext && safeNext !== String(dest) && entry.cursors.size < 12) {
      next = random(); entry.cursors.set(next, { key, url: safeNext });
    }
    return { items: collection.slice(0, LIMIT).map((x) => itemSummary(x, key)).filter(Boolean), next };
  }

  function forget(sid) { pending.delete(sid); grants.delete(sid); }

  async function disconnect(req, sid) {
    assertOrigin(req, true);
    const entry = grants.get(sid);
    forget(sid);
    if (!entry) return { revoked: true };
    try {
      if (entry.refreshing) await entry.refreshing;
      const response = await remote(API + '/disconnect', { method: 'POST', headers: { Authorization: 'OAuth ' + entry.access } });
      return { revoked: response.status === 204 };
    } catch { return { revoked: false }; }
  }

  function close() { if (timer) clearInterval(timer); pending.clear(); grants.clear(); }

  return { configured: Boolean(redirect), origin: redirect?.origin ?? null, begin, callback, status, items, disconnect, forget, close };
}
