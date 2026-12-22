import { createDownloader } from './ytdlp.js';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { openDb, parseTags, encodeTags, decodeTags } from './db.js';
import { hashPassword, verifyPassword, newToken, parseCookies } from './auth.js';
import { createScApi, ScError, profileSlug } from './scapi.js';
import { createScLibrary } from './sclibrary.js';
import { recommend, bridge, mixWave, buildContext, describeProfile, buildContextSignals, buildProfiles, applyTagOverrides, buildSoundProfile } from './recommender.js';
import { sanitizeFeatures, describeSound } from './sound.js';
import { BINS, bestMoment, segmentsToBins, seekBin } from './moments.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const { version: VERSION } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const MAX_UPLOAD = 100 * 1024 * 1024; // 100 МБ — без жёстких лимитов на длину миксов
const SESSION_TTL = 30 * 24 * 3600 * 1000;

const AUDIO_TYPES = {
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/ogg': 'ogg', 'audio/opus': 'opus',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/flac': 'flac',
  'audio/x-flac': 'flac', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac',
  'audio/webm': 'webm',
};
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.png': 'image/png', '.webmanifest': 'application/manifest+json; charset=utf-8', '.json': 'application/json; charset=utf-8',
};
const TASTE_ACTIONS = new Set(['forget', 'boost', 'block']);
const EVENT_TYPES = new Set(['play', 'complete', 'skip', 'preview_complete', 'preview_skip']);
// Без входа доступны только вход и сведения о сервере: загрузки и каталог видят свои
const PUBLIC_API = new Set(['/api/me', '/api/login', '/api/register', '/api/local-session', '/api/logout']);
const REPORT_REASONS = new Set(['copyright', 'illegal', 'spam', 'impersonation']);

// Перемотка обрывает ответ на середине. pipe() оставил бы файл открытым навсегда, pipeline закрывает обе стороны.
const sendFile = (res, file, options) => pipeline(fs.createReadStream(file, options), res, () => {});

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function createApp({ dataDir = path.join(ROOT, 'data'), downloader = createDownloader(), scApi = null,
  cacheMb = 3072, localAccess = true, registration = true } = {}) {
  const uploadsDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const db = openDb(path.join(dataDir, 'neyami.db'));
  const q = (sql) => db.prepare(sql);
  const sc = createScLibrary({ db, uploadsDir, api: scApi ?? createScApi({ dataDir }), cacheLimit: cacheMb * 1024 * 1024,
    // если SoundCloud поменял формат потока, а yt-dlp установлен — пробуем им
    fallback: downloader ? (link) => downloader.download(link) : null });
  // Архив из старых версий доступен отдельно. Группируем только одинаковые файлы.
  const legacy = new Map();
  const duplicates = new Set(q("SELECT size FROM tracks WHERE source='archive' GROUP BY size HAVING COUNT(*) > 1").all().map(row => row.size));
  for (const row of q("SELECT id, title, size, file, source_url FROM tracks WHERE source='archive' ORDER BY id").all()) {
    let key = row.id;
    if (duplicates.has(row.size) && /^[a-f0-9]+\.[a-z0-9]+$/i.test(row.file) && row.size <= MAX_UPLOAD) {
      try { key = crypto.createHash('sha256').update(fs.readFileSync(path.join(uploadsDir, row.file))).digest('hex'); } catch { /* missing file */ }
    }
    if (!legacy.has(key)) legacy.set(key, row);
  }
  // Старые синтезированные WAV остаются на диске для обратимости обновления.
  db.exec(`CREATE TEMP VIEW catalog AS SELECT * FROM tracks
    WHERE ((size > 0 AND mime LIKE 'audio/%') OR sc_id IS NOT NULL) AND COALESCE(source, '') <> 'archive'
      AND NOT (description = 'Синтезированный демо-трек.' AND mime = 'audio/wav'
      AND size = 768044 AND duration = 24 AND user_id IN
      (SELECT id FROM users WHERE bio LIKE 'Демо-артист:%'))`);
  // All legacy seed users share a single salted hash. Keep unrelated accounts intact.
  db.exec(`CREATE TEMP VIEW active_users AS SELECT * FROM users
    WHERE pass_hash NOT IN (SELECT DISTINCT u.pass_hash FROM users u JOIN tracks t ON t.user_id=u.id
      WHERE u.bio LIKE 'Демо-артист:%' AND t.description='Синтезированный демо-трек.'
        AND t.mime='audio/wav' AND t.size=768044 AND t.duration=24)`);
  db.function('fold', (value) => String(value).normalize('NFC').toLowerCase());

  // ---------- helpers ----------
  const send = (res, status, body, headers = {}) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
    res.end(data);
  };

  const readJson = (req, limit = 64 * 1024) => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { chunks.length = 0; reject(new HttpError(413, 'Слишком большой запрос')); }
      else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ниже */ }
      if (body && typeof body === 'object' && !Array.isArray(body)) resolve(body);
      else reject(new HttpError(400, 'Некорректный JSON'));
    });
    req.on('error', reject);
  });

  const currentUser = (req) => {
    const token = parseCookies(req.headers.cookie).sid;
    if (!token) return null;
    const row = q(`SELECT u.id, u.username, s.created_at FROM sessions s JOIN active_users u ON u.id = s.user_id
                   WHERE s.token = ?`).get(token);
    if (!row || Date.now() - row.created_at > SESSION_TTL) return null;
    return { id: row.id, username: row.username };
  };
  const requireUser = (req) => {
    const u = currentUser(req);
    if (!u) throw new HttpError(401, 'Нужно войти');
    return u;
  };

  // За HTTPS-прокси или туннелем (например, для iPhone вне дома) cookie помечается Secure
  const isHttps = (req) => req.socket.encrypted || (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && req.headers['x-forwarded-proto'] === 'https');

  // ---------- защита от подбора пароля: не больше 10 ошибок на имя и 50 на адрес за 15 минут ----------
  const attempts = new Map(); // ключ → { n, until }
  const clientIp = (req) => {
    const ip = req.socket.remoteAddress;
    const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim();
    return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip) && forwarded ? forwarded : ip; // прокси на этом же сервере
  };
  const countAttempt = (req, name) => {
    const now = Date.now();
    if (attempts.size > 5000) for (const [key, a] of attempts) if (a.until < now) attempts.delete(key);
    const ip = clientIp(req);
    const checks = [[`${ip}|${name.normalize('NFC').toLowerCase()}`, 10], [ip, 50]].map(([key, max]) => {
      let a = attempts.get(key);
      if (!a || a.until < now) attempts.set(key, a = { n: 0, until: now + 15 * 60_000 });
      return { a, max };
    });
    if (checks.some(({ a, max }) => a.n >= max)) throw new HttpError(429, 'Слишком много попыток входа. Подождите 15 минут.');
    // считаем до проверки пароля, иначе параллельные запросы прошли бы мимо ограничения
    for (const { a } of checks) a.n++;
    return () => { for (const { a } of checks) a.n--; };
  };

  const startSession = (req, res, userId, user) => {
    const previous = parseCookies(req.headers.cookie).sid;
    if (previous) q('DELETE FROM sessions WHERE token = ?').run(previous);
    const token = newToken();
    q('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)').run(token, userId, Date.now());
    send(res, 200, { user }, {
      'Set-Cookie': `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL / 1000}${isHttps(req) ? '; Secure' : ''}`,
    });
  };

  const TRACK_SELECT = `
    SELECT t.id, t.user_id, t.title, t.file, t.description, t.tags, t.explicit, t.duration, t.energy_peak, t.features, t.created_at,
           t.sc_id, t.source_url, t.artwork, t.preview, t.drm, t.ext_plays, COALESCE(t.artist_name, u.username) AS artist,
           (SELECT COUNT(*) FROM reactions r WHERE r.track_id = t.id AND r.value = 1) AS likes,
           (SELECT COUNT(*) FROM events e WHERE e.track_id = t.id AND e.type = 'play') AS plays,
           COALESCE((SELECT value FROM reactions mr WHERE mr.track_id = t.id AND mr.user_id = ?), 0) AS my_reaction
    FROM catalog t JOIN users u ON u.id = t.user_id`;

  const heatStmt = () => q('SELECT bin, heard, seeks FROM track_heat WHERE track_id = ?');
  const loadHeat = (trackId) => {
    const heat = { heard: new Array(BINS).fill(0), seeks: new Array(BINS).fill(0) };
    for (const r of heatStmt().all(trackId)) { heat.heard[r.bin] = r.heard; heat.seeks[r.bin] = r.seeks; }
    return heat;
  };

  const versionOf = (r) => (r.sc_id ? 'sc' + r.sc_id : r.file.split('.')[0]);
  const toTrack = (r) => ({
    moment: bestMoment(loadHeat(r.id), r.duration, r.energy_peak),
    id: r.id, version: versionOf(r), title: r.title, description: r.description, tags: decodeTags(r.tags),
    explicit: Boolean(r.explicit), duration: r.duration, created_at: r.created_at,
    artist: { id: r.user_id, username: r.artist },
    likes: r.likes, plays: r.plays, my_reaction: r.my_reaction,
    features: sanitizeFeatures(r.features),
    ...(r.sc_id ? { source: 'soundcloud', link: r.source_url, artwork: r.artwork, preview: Boolean(r.preview), drm: Boolean(r.drm), sc_plays: r.ext_plays } : { source: 'upload' }),
  });

  const getTrack = (id, viewerId = 0) => {
    const row = q(`${TRACK_SELECT} WHERE t.id = ?`).get(viewerId, id);
    if (!row) throw new HttpError(404, 'Трек не найден');
    return row;
  };

  // ---------- routes ----------
  const routes = [];
  const decodeParam = (value) => {
    try { return decodeURIComponent(value); } catch { throw new HttpError(400, 'Некорректный адрес'); }
  };
  const route = (method, pattern, handler) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    routes.push({ method, re, keys, handler });
  };

  route('POST', '/api/register', async (req, res) => {
    if (!registration) throw new HttpError(403, 'Регистрация на этом сервере закрыта');
    const { username, password } = await readJson(req);
    const name = String(username ?? '').trim();
    if (typeof username !== 'string' || typeof password !== 'string') throw new HttpError(400, 'Введите имя и пароль');
    if (!/^[\p{L}\p{N}_.-]{3,32}$/u.test(name)) throw new HttpError(400, 'Имя: 3–32 символа, буквы, цифры, _ . -');
    if (String(password ?? '').length < 8) throw new HttpError(400, 'Пароль — минимум 8 символов');
    if (q('SELECT 1 FROM users WHERE fold(username) = fold(?)').get(name)) throw new HttpError(409, 'Имя уже занято');
    const hash = await hashPassword(password);
    // пока считался пароль, имя могли занять
    if (q('SELECT 1 FROM users WHERE fold(username) = fold(?)').get(name)) throw new HttpError(409, 'Имя уже занято');
    const { lastInsertRowid } = q('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)')
      .run(name, hash, Date.now());
    startSession(req, res, Number(lastInsertRowid), { id: Number(lastInsertRowid), username: name });
  });

  route('POST', '/api/login', async (req, res) => {
    const { username, password } = await readJson(req);
    const name = String(username ?? '').trim().slice(0, 100);
    const forgive = countAttempt(req, name);
    const row = q('SELECT id, username, pass_hash FROM active_users WHERE fold(username) = fold(?) ORDER BY username = ? COLLATE BINARY DESC LIMIT 1').get(name, name);
    if (typeof username !== 'string' || typeof password !== 'string' || !row || !await verifyPassword(password, row.pass_hash)) throw new HttpError(401, 'Неверное имя или пароль');
    forgive();
    startSession(req, res, row.id, { id: row.id, username: row.username });
  });

  route('POST', '/api/logout', async (req, res) => {
    const token = parseCookies(req.headers.cookie).sid;
    if (token) q('DELETE FROM sessions WHERE token = ?').run(token);
    send(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
  });

  route('GET', '/api/legacy', (req, res) => {
    const links = q("SELECT title,source_url FROM tracks WHERE mime='text/html' AND size=0").all();
    send(res, 200, { files: [...legacy.values()].map(({id, title}) => ({id, title})),
      links: links.filter(x => /^https:\/\/music\.yandex\.(ru|com)\//i.test(x.source_url)) });
  });
  route('GET', '/api/legacy/:id', (req, res, params) => {
    const item = [...legacy.values()].find(x => x.id === Number(params.id));
    if (!item || path.basename(item.file) !== item.file) throw new HttpError(404, 'Запись не найдена');
    const file = path.join(uploadsDir, item.file);
    if (!fs.existsSync(file)) throw new HttpError(404, 'Файл не найден');
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': fs.statSync(file).size, 'X-Content-Type-Options': 'nosniff' });
    sendFile(res, file);
  });

  // ---------- Локальный профиль: на своём компьютере NEYAMI открывается без регистрации ----------
  const isLocal = (req) => localAccess && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) &&
    /^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(req.headers.host ?? '') && !req.headers['x-forwarded-for'] && !req.headers.forwarded;
  route('GET', '/api/me', async (req, res) => send(res, 200, { user: currentUser(req), local: isLocal(req), version: VERSION }));
  route('POST', '/api/local-session', async (req, res) => {
    if (!isLocal(req) || req.headers.origin !== 'http://' + req.headers.host) throw new HttpError(403, 'Вход без пароля доступен только на этом компьютере');
    let row = q("SELECT id, username FROM users WHERE pass_hash = '!local' ORDER BY id LIMIT 1").get();
    if (!row) {
      let base = 'me';
      try { base = os.userInfo().username; } catch { /* нет имени в системе */ }
      if (!/^[\p{L}\p{N}_.-]{3,32}$/u.test(base)) base = 'listener';
      let name = base;
      for (let i = 2; q('SELECT 1 FROM users WHERE fold(username) = fold(?)').get(name); i++) name = base.slice(0, 28) + i;
      const id = Number(q("INSERT INTO users (username, pass_hash, bio, created_at) VALUES (?, '!local', '', ?)").run(name, Date.now()).lastInsertRowid);
      row = { id, username: name };
    }
    startSession(req, res, row.id, { id: row.id, username: row.username });
  });

  // ---------- SoundCloud: поиск, ссылки, профиль, плейлисты — без ключей и пароля ----------
  const abortOnClose = (res) => {
    const controller = new AbortController();
    res.once('close', () => { if (!res.writableFinished) controller.abort(); });
    return controller.signal;
  };
  const scTracks = (me, ids) => ids.map((id) => {
    const row = q(`${TRACK_SELECT} WHERE t.id = ?`).get(me.id, id);
    return row ? toTrack(row) : null;
  }).filter(Boolean);
  const unique = (ids) => [...new Set(ids)];

  const pageOffset = (url) => Math.min(500, Math.max(0, Math.trunc(Number(url.searchParams.get('offset'))) || 0));
  route('GET', '/api/sc/search', async (req, res, _p, url) => {
    const me = requireUser(req);
    const offset = pageOffset(url);
    const text = url.searchParams.get('q');
    const options = { offset, signal: abortOnClose(res) };
    const kind = url.searchParams.get('kind') ?? 'tracks';
    const next = (page) => (page.next ? offset + 20 : null);
    if (kind === 'users') {
      const page = await sc.api.searchUsers(text, options);
      return send(res, 200, { users: page.items, next: next(page) });
    }
    if (kind === 'playlists') {
      const page = await sc.api.searchPlaylists(text, options);
      return send(res, 200, { playlists: page.items.filter((p) => p.count > 0), next: next(page) });
    }
    if (kind !== 'tracks') throw new HttpError(400, 'Что искать: tracks, users или playlists');
    const page = await sc.api.search(text, options);
    send(res, 200, { tracks: scTracks(me, unique(sc.upsert(page.items))), next: next(page) });
  });
  // Страница артиста SoundCloud: популярное, новое и плейлисты
  route('GET', '/api/sc/artist/:slug', async (req, res, p) => {
    requireUser(req);
    send(res, 200, { artist: await sc.api.user(profileSlug(decodeParam(p.slug)), { signal: abortOnClose(res) }) });
  });
  route('GET', '/api/sc/artist/:id/:section', async (req, res, p, url) => {
    const me = requireUser(req);
    if (!/^\d{1,20}$/.test(p.id)) throw new HttpError(400, 'Неверный артист');
    const signal = abortOnClose(res);
    if (p.section === 'playlists') return send(res, 200, { playlists: await sc.api.playlists(p.id, { signal, liked: false }) });
    if (!['top', 'tracks'].includes(p.section)) throw new HttpError(404, 'Не найдено');
    const page = await sc.api[p.section](p.id, { next: url.searchParams.get('next') || undefined, signal });
    send(res, 200, { tracks: scTracks(me, unique(sc.upsert(page.items))), next: page.next });
  });
  route('POST', '/api/sc/open', async (req, res) => {
    const me = requireUser(req);
    const { url: link } = await readJson(req, 4096);
    const found = await sc.api.resolve(link, { signal: abortOnClose(res) });
    // открытую ссылку человек выбрал сам — такие треки годятся и для волны
    send(res, 200, { kind: found.kind, title: found.title, slug: found.user?.slug, tracks: scTracks(me, unique(sc.upsert(found.tracks, { wave: true }))) });
  });
  route('GET', '/api/sc/profile', async (req, res) => {
    const me = requireUser(req);
    const link = sc.getLink(me.id);
    if (link) sc.syncLikes(me.id).catch(() => {}); // лайки обновляются сами, не чаще раза в полчаса
    send(res, 200, { profile: link });
  });
  route('PUT', '/api/sc/profile', async (req, res) => {
    const me = requireUser(req);
    const { profile } = await readJson(req, 2048);
    const link = await sc.link(me.id, profileSlug(String(profile ?? '')));
    const synced = await sc.syncLikes(me.id, { force: true }).catch((e) => ({ error: e.message }));
    send(res, 200, { profile: sc.getLink(me.id) ?? link, ...synced });
  });
  route('DELETE', '/api/sc/profile', async (req, res) => {
    sc.unlink(requireUser(req).id);
    send(res, 200, { profile: null });
  });
  route('POST', '/api/sc/sync', async (req, res) => {
    const me = requireUser(req);
    send(res, 200, await sc.syncLikes(me.id, { force: true }));
  });
  route('GET', '/api/sc/library/:section', async (req, res, p, url) => {
    const me = requireUser(req);
    const link = sc.getLink(me.id);
    if (!link) throw new HttpError(404, 'Подключите профиль SoundCloud');
    const signal = abortOnClose(res);
    if (p.section === 'playlists') return send(res, 200, { playlists: await sc.api.playlists(link.sc_user_id, { signal }) });
    if (!['likes', 'tracks'].includes(p.section)) throw new HttpError(404, 'Не найдено');
    const next = url.searchParams.get('next') || undefined;
    const page = await sc.api[p.section](link.sc_user_id, { next, signal });
    send(res, 200, { tracks: scTracks(me, unique(sc.upsert(page.items, { wave: true }))), next: page.next });
  });
  route('GET', '/api/sc/playlists/:id', async (req, res, p) => {
    const me = requireUser(req);
    const list = await sc.api.playlist(p.id, { signal: abortOnClose(res) });
    send(res, 200, { playlist: { ...list, tracks: undefined }, tracks: scTracks(me, unique(sc.upsert(list.tracks, { wave: true }))) });
  });
  /** Жанр в тегах, названии или описании трека — тогда поиск SoundCloud нашёл именно его. */
  const fitsTag = (t, tag) => {
    if (t.tags.includes(tag)) return true;
    const text = `${t.title} ${t.tags.join(' ')}`.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ');
    return tag.split('-').filter((w) => w.length > 2 && w !== 'and').every((w) => text.includes(w));
  };
  /**
   * Треки SoundCloud по жанрам: без коротких отрывков и многочасовых миксов, жанр — первым тегом.
   * Сначала те, где жанр указан явно; остальные результаты поиска — только если таких мало.
   */
  async function searchTags(tags, signal) {
    const pages = await Promise.allSettled(tags.map((tag) => sc.api.search(tag, { limit: 25, signal })));
    const found = [];
    pages.forEach((x, i) => {
      if (x.status !== 'fulfilled') return;
      const usable = x.value.items.filter((t) => t.duration > 30 && t.duration < 900 && !t.drm && !t.preview);
      const fitting = usable.filter((t) => fitsTag(t, tags[i]));
      for (const t of fitting.length >= 5 ? fitting : usable) found.push({ ...t, tags: [...new Set([tags[i], ...t.tags])].slice(0, 6) });
    });
    if (!found.length) throw pages.find((x) => x.status === 'rejected')?.reason ?? new HttpError(404, 'SoundCloud ничего не нашёл');
    return unique(sc.upsert(found, { wave: true }));
  }
  // Первый запуск: человек выбирает пару жанров, волна стартует с них
  route('POST', '/api/sc/start', async (req, res) => {
    const me = requireUser(req);
    const { tags } = await readJson(req, 4096);
    const picked = parseTags(tags).slice(0, 5);
    if (!picked.length) throw new HttpError(400, 'Выберите хотя бы один жанр');
    q(`INSERT INTO wave_settings (user_id, start_tags) VALUES (?, ?)
       ON CONFLICT (user_id) DO UPDATE SET start_tags = excluded.start_tags`).run(me.id, picked.join(','));
    send(res, 200, { added: (await searchTags(picked, abortOnClose(res))).length });
  });
  // Популярное на SoundCloud с этим тегом; сначала треки, где тег указан явно
  route('GET', '/api/sc/tag/:tag', async (req, res, p, url) => {
    const me = requireUser(req);
    const tag = parseTags(decodeParam(p.tag))[0];
    if (!tag) throw new HttpError(400, 'Укажите тег');
    const options = { offset: pageOffset(url), signal: abortOnClose(res) };
    let page = await sc.api.tagged(tag, options);
    if (!page.items.length && !options.offset) page = await sc.api.search(tag.replaceAll('-', ' '), options);
    const items = [...page.items.filter((t) => fitsTag(t, tag)), ...page.items.filter((t) => !fitsTag(t, tag))];
    send(res, 200, { tracks: scTracks(me, unique(sc.upsert(items))), next: page.next ? options.offset + 20 : null });
  });
  route('GET', '/api/cache', async (req, res) => {
    requireUser(req);
    send(res, 200, sc.cacheInfo());
  });

  // Лента / поиск. Сортировка только по времени или по явным метрикам — никакой скрытой «выдачи».
  route('GET', '/api/tracks', async (req, res, _p, url) => {
    const me = currentUser(req);
    if (url.searchParams.has('ids')) { // конкретные треки в заданном порядке — чтобы продолжить с того же места
      const ids = unique(url.searchParams.get('ids').split(',').map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)).slice(0, 200);
      return send(res, 200, { tracks: scTracks(me ?? { id: 0 }, ids) });
    }
    const where = [];
    const args = [me?.id ?? 0];
    const text = url.searchParams.get('q')?.trim();
    if (text) {
      where.push('(fold(t.title) LIKE ? OR fold(u.username) LIKE ? OR fold(t.tags) LIKE ? OR fold(t.description) LIKE ?)');
      const like = `%${text.toLowerCase().normalize('NFC').replace(/[%_]/g, '')}%`;
      args.push(like, like, like, like);
    }
    const tag = parseTags(url.searchParams.get('tag') ?? '')[0];
    if (tag) { where.push('t.tags LIKE ?'); args.push(`%,${tag},%`); }
    // свои загрузки отдельно; треки SoundCloud видны по тегу, в лайках, волне и поиске SoundCloud
    else where.push('t.sc_id IS NULL');
    const user = url.searchParams.get('user');
    if (user) { where.push('u.username = ?'); args.push(user); }
    if (url.searchParams.get('feed') === 'following' && me) {
      where.push('t.user_id IN (SELECT artist_id FROM follows WHERE follower_id = ?)');
      args.push(me.id);
    }
    const order = url.searchParams.get('sort') === 'top' ? 'likes DESC, t.created_at DESC' : 't.created_at DESC';
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(url.searchParams.get('limit'))) || 50));
    const rows = q(`${TRACK_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                    ORDER BY ${order} LIMIT ${limit}`).all(...args);
    send(res, 200, { tracks: rows.map(toTrack) });
  });

  route('GET', '/api/tracks/:id/similar', async (req, res, p) => {
    const me = requireUser(req);
    const track = getTrack(Number(p.id), me.id);
    if (!track.sc_id) throw new HttpError(400, 'Похожие треки есть только для музыки из SoundCloud');
    const known = q('SELECT COUNT(*) AS n FROM sc_related WHERE track_id = ?').get(track.id).n;
    await sc.expand(track.id, { force: !known }).catch((e) => { if (!known) throw e; });
    const ids = q('SELECT related_id FROM sc_related WHERE track_id = ? ORDER BY rank, related_id LIMIT 100').all(track.id).map((r) => r.related_id);
    send(res, 200, { track: toTrack(track), tracks: scTracks(me, ids) });
  });

  route('GET', '/api/tracks/:id', async (req, res, p) => {
    send(res, 200, { track: toTrack(getTrack(Number(p.id), currentUser(req)?.id ?? 0)) });
  });

  // Загрузка: тело запроса — сам аудиофайл, метаданные — в query string.
  route('POST', '/api/tracks', async (req, res, _p, url) => {
    const me = requireUser(req);
    const mime = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    const ext = Object.hasOwn(AUDIO_TYPES, mime) && AUDIO_TYPES[mime];
    if (!ext) throw new HttpError(415, 'Поддерживаются mp3, ogg, opus, wav, flac, m4a, aac, webm');
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > MAX_UPLOAD) throw new HttpError(413, 'Файл больше 100 МБ');
    const title = String(url.searchParams.get('title') ?? '').trim().slice(0, 200);
    if (!title) throw new HttpError(400, 'Укажите название');

    const fileName = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
    const filePath = path.join(uploadsDir, fileName);
    const size = await new Promise((resolve, reject) => {
      let total = 0;
      const out = fs.createWriteStream(filePath);
      const fail = (err) => { out.destroy(); fs.rm(filePath, { force: true }, () => reject(err)); };
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_UPLOAD) { req.unpipe(out); fail(new HttpError(413, 'Файл больше 100 МБ')); }
      });
      req.on('error', fail);
      out.on('error', fail);
      out.on('finish', () => resolve(total));
      req.pipe(out);
    });
    if (size === 0) { fs.rmSync(filePath, { force: true }); throw new HttpError(400, 'Пустой файл'); }

    const duration = Number(url.searchParams.get('duration'));
    const peak = Number(url.searchParams.get('peak'));
    const features = sanitizeFeatures(url.searchParams.get('features'));
    const { lastInsertRowid } = q(`INSERT INTO tracks (user_id, title, description, tags, explicit, file, mime, size, duration, energy_peak, features, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      me.id, title, String(url.searchParams.get('description') ?? '').slice(0, 5000),
      encodeTags(parseTags(url.searchParams.get('tags'))), url.searchParams.get('explicit') === '1' ? 1 : 0,
      fileName, mime, size, Number.isFinite(duration) && duration > 0 ? duration : null,
      Number.isFinite(peak) && peak >= 0 ? peak : null, features ? JSON.stringify(features) : null, Date.now(),
    );
    send(res, 201, { track: toTrack(getTrack(Number(lastInsertRowid), me.id)) });
  });

  route('DELETE', '/api/tracks/:id', async (req, res, p) => {
    const me = requireUser(req);
    const row = q('SELECT user_id, file FROM catalog WHERE id = ?').get(Number(p.id));
    if (!row) throw new HttpError(404, 'Трек не найден');
    if (row.user_id !== me.id) throw new HttpError(403, 'Удалять можно только свои треки');
    q('DELETE FROM tracks WHERE id = ?').run(Number(p.id));
    fs.rm(path.join(uploadsDir, row.file), { force: true }, () => {});
    send(res, 200, { ok: true });
  });

  route('GET', '/api/tracks/:id/stream', async (req, res, p) => {
    let row = q('SELECT id, file, mime, size, sc_id, source_url, drm FROM catalog WHERE id = ?').get(Number(p.id));
    if (!row) throw new HttpError(404, 'Трек не найден');
    if (row.drm) throw new HttpError(451, 'Этот трек правообладатель разрешает слушать только в приложении SoundCloud');
    const version = new URL(req.url, 'http://localhost').searchParams.get('v');
    if (version && version !== versionOf(row)) throw new HttpError(404, 'Запись изменилась');
    if (row.sc_id) {
      requireUser(req); // звук SoundCloud сервер берёт только для своих слушателей
      row = { ...row, ...(await sc.ensureAudio(row)) };
      if (res.destroyed) return;
    }
    const filePath = path.join(uploadsDir, row.file);
    let size;
    try { ({ size } = fs.statSync(filePath)); } catch { throw new HttpError(404, 'Файл не найден'); }
    const base = { 'Content-Type': row.mime, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff',
                   'Cache-Control': 'private, max-age=3600' };
    const range = req.headers.range;
    if (!range) {
      res.writeHead(200, { ...base, 'Content-Length': size });
      return sendFile(res, filePath);
    }
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    let start, end;
    if (m && m[1] !== '') { start = Number(m[1]); end = m[2] !== '' ? Math.min(Number(m[2]), size - 1) : size - 1; }
    else if (m && m[2] !== '') { start = Math.max(0, size - Number(m[2])); end = size - 1; }
    if (!m || start === undefined || start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    sendFile(res, filePath, { start, end });
  });

  // Заранее скачать следующий трек очереди в кеш: переход начнётся без паузы
  route('POST', '/api/tracks/:id/prefetch', async (req, res, p) => {
    requireUser(req);
    const row = q('SELECT id, file, mime, size, sc_id, source_url, drm FROM catalog WHERE id = ?').get(Number(p.id));
    if (!row) throw new HttpError(404, 'Трек не найден');
    if (row.sc_id && !row.drm) await sc.ensureAudio(row);
    send(res, 200, { ok: true });
  });

  // Признаки звука считает браузер после прослушивания; сервер принимает их один раз
  route('POST', '/api/tracks/:id/features', async (req, res, p) => {
    const me = requireUser(req);
    const id = Number(p.id);
    const row = q('SELECT user_id, sc_id, features, duration, energy_peak FROM catalog WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, 'Трек не найден');
    if (!row.sc_id && row.user_id !== me.id) throw new HttpError(403, 'Признаки своей записи присылает её автор');
    const body = await readJson(req);
    const features = sanitizeFeatures(body.features);
    if (!features) throw new HttpError(400, 'Нет признаков');
    const duration = Number(body.duration);
    const peak = body.peak == null ? NaN : Number(body.peak);
    if (!row.features) {
      q('UPDATE tracks SET features = ?, duration = COALESCE(duration, ?), energy_peak = COALESCE(energy_peak, ?) WHERE id = ?')
        .run(JSON.stringify(features), Number.isFinite(duration) && duration > 0 ? duration : null,
          Number.isFinite(peak) && peak >= 0 ? peak : null, id);
    }
    send(res, 200, { features: sanitizeFeatures(q('SELECT features FROM tracks WHERE id = ?').get(id).features) });
  });

  route('POST', '/api/tracks/:id/react', async (req, res, p) => {
    const me = requireUser(req);
    const id = Number(p.id);
    getTrack(id);
    const value = Math.sign(Number((await readJson(req)).value) || 0);
    // новая оценка — новое мнение: отметка «забыт» снимается
    q('DELETE FROM taste_forgotten WHERE user_id = ? AND track_id = ?').run(me.id, id);
    if (value === 0) q('DELETE FROM reactions WHERE user_id = ? AND track_id = ?').run(me.id, id);
    else q(`INSERT INTO reactions (user_id, track_id, value, created_at) VALUES (?, ?, ?, ?)
            ON CONFLICT (user_id, track_id) DO UPDATE SET value = excluded.value, created_at = excluded.created_at`)
      .run(me.id, id, value, Date.now());
    send(res, 200, { track: toTrack(getTrack(id, me.id)) });
  });

  route('POST', '/api/tracks/:id/report', async (req, res, p) => {
    const me = requireUser(req);
    const id = Number(p.id);
    getTrack(id);
    const { reason, details } = await readJson(req);
    if (!REPORT_REASONS.has(reason)) throw new HttpError(400, 'Жалоба возможна только на нарушение закона или прав');
    q('INSERT INTO reports (user_id, track_id, reason, details, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(me.id, id, reason, String(details ?? '').slice(0, 2000), Date.now());
    send(res, 201, { ok: true });
  });

  route('POST', '/api/events', async (req, res) => {
    const me = requireUser(req);
    const { track_id, type, position, duration } = await readJson(req);
    if (!EVENT_TYPES.has(type)) throw new HttpError(400, 'Неизвестный тип события');
    getTrack(Number(track_id));
    if (getSettings(me.id).private_mode) return send(res, 202, { ok: true, stored: false });
    const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : null);
    q('INSERT INTO events (user_id, track_id, type, position, duration, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(me.id, Number(track_id), type, num(position), num(duration), Date.now());
    send(res, 201, { ok: true });
  });

  route('GET', '/api/likes', async (req, res) => {
    const me = requireUser(req);
    const rows = q(`${TRACK_SELECT} JOIN reactions lr ON lr.track_id = t.id AND lr.user_id = ? AND lr.value = 1
                    ORDER BY lr.created_at DESC`).all(me.id, me.id);
    send(res, 200, { tracks: rows.map(toTrack) });
  });

  // Что играло: каждый трек один раз, сначала недавние
  route('GET', '/api/history', async (req, res) => {
    const me = requireUser(req);
    const rows = q(`SELECT track_id AS id, MAX(created_at) AS at FROM events
      WHERE user_id = ? AND type IN ('play', 'complete') GROUP BY track_id ORDER BY at DESC LIMIT 200`).all(me.id);
    send(res, 200, { tracks: scTracks(me, rows.map((r) => r.id)) });
  });

  // ---------- Свои плейлисты ----------
  const MAX_PLAYLIST = 1000;
  const playlistTitle = (value) => {
    const title = String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!title) throw new HttpError(400, 'Назовите плейлист');
    return title;
  };
  const ownPlaylist = (me, id) => {
    const row = q('SELECT id, title, created_at, updated_at FROM playlists WHERE id = ? AND user_id = ?').get(Number(id), me.id);
    if (!row) throw new HttpError(404, 'Плейлист не найден');
    return row;
  };
  const playlistIds = (id) => q(`SELECT track_id FROM playlist_tracks WHERE playlist_id = ? AND track_id IN (SELECT id FROM catalog)
    ORDER BY position, track_id`).all(id).map((r) => r.track_id);
  const touch = (id) => q('UPDATE playlists SET updated_at = ? WHERE id = ?').run(Date.now(), id);
  /** Дописывает треки в конец; те, что уже есть, пропускает. → сколько добавлено */
  const addToPlaylist = (id, trackIds) => {
    const ids = unique((Array.isArray(trackIds) ? trackIds : [trackIds]).map(Number)).filter((x) => q('SELECT 1 FROM catalog WHERE id = ?').get(x));
    if (!ids.length) throw new HttpError(404, 'Трек не найден');
    const { n, last } = q('SELECT COUNT(*) AS n, COALESCE(MAX(position), 0) AS last FROM playlist_tracks WHERE playlist_id = ?').get(id);
    if (n + ids.length > MAX_PLAYLIST) throw new HttpError(400, `В плейлисте может быть до ${MAX_PLAYLIST} треков`);
    const add = q('INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)');
    let added = 0;
    ids.forEach((trackId, i) => { added += Number(add.run(id, trackId, last + 1 + i).changes); });
    if (added) touch(id);
    return added;
  };
  const transaction = (work) => {
    db.exec('BEGIN');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  route('GET', '/api/playlists', async (req, res, _p, url) => {
    const me = requireUser(req);
    const track = Number(url.searchParams.get('track')) || 0; // в каких плейлистах этот трек уже есть
    const rows = q(`SELECT p.id, p.title, p.updated_at,
        (SELECT COUNT(*) FROM playlist_tracks x WHERE x.playlist_id = p.id AND x.track_id IN (SELECT id FROM catalog)) AS count,
        (SELECT t.artwork FROM playlist_tracks x JOIN tracks t ON t.id = x.track_id
          WHERE x.playlist_id = p.id AND t.artwork IS NOT NULL ORDER BY x.position LIMIT 1) AS artwork,
        EXISTS (SELECT 1 FROM playlist_tracks x WHERE x.playlist_id = p.id AND x.track_id = ?) AS has
      FROM playlists p WHERE p.user_id = ? ORDER BY p.updated_at DESC, p.id DESC`).all(track, me.id);
    send(res, 200, { playlists: rows.map((r) => ({ ...r, has: Boolean(r.has) })) });
  });
  route('POST', '/api/playlists', async (req, res) => {
    const me = requireUser(req);
    const { title, track_ids: ids = [] } = await readJson(req);
    const name = playlistTitle(title);
    const id = transaction(() => {
      const now = Date.now();
      const created = Number(q('INSERT INTO playlists (user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(me.id, name, now, now).lastInsertRowid);
      if (Array.isArray(ids) && ids.length) addToPlaylist(created, ids);
      return created;
    });
    send(res, 201, { playlist: { ...ownPlaylist(me, id), count: playlistIds(id).length } });
  });
  route('GET', '/api/playlists/:id', async (req, res, p) => {
    const me = requireUser(req);
    const playlist = ownPlaylist(me, p.id);
    send(res, 200, { playlist, tracks: scTracks(me, playlistIds(playlist.id)) });
  });
  route('PATCH', '/api/playlists/:id', async (req, res, p) => {
    const me = requireUser(req);
    const { id } = ownPlaylist(me, p.id);
    q('UPDATE playlists SET title = ?, updated_at = ? WHERE id = ?').run(playlistTitle((await readJson(req)).title), Date.now(), id);
    send(res, 200, { playlist: ownPlaylist(me, id) });
  });
  route('DELETE', '/api/playlists/:id', async (req, res, p) => {
    const me = requireUser(req);
    q('DELETE FROM playlists WHERE id = ?').run(ownPlaylist(me, p.id).id);
    send(res, 200, { ok: true });
  });
  route('POST', '/api/playlists/:id/tracks', async (req, res, p) => {
    const me = requireUser(req);
    const { id } = ownPlaylist(me, p.id);
    const { track_ids: ids } = await readJson(req);
    send(res, 200, { added: transaction(() => addToPlaylist(id, ids)) });
  });
  route('DELETE', '/api/playlists/:id/tracks/:track', async (req, res, p) => {
    const me = requireUser(req);
    const { id } = ownPlaylist(me, p.id);
    if (q('DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?').run(id, Number(p.track)).changes) touch(id);
    send(res, 200, { ok: true });
  });
  // Новый порядок: список id целиком. Треки, которых в нём нет, остаются в конце.
  route('PUT', '/api/playlists/:id/order', async (req, res, p) => {
    const me = requireUser(req);
    const { id } = ownPlaylist(me, p.id);
    const { track_ids: wanted } = await readJson(req);
    if (!Array.isArray(wanted)) throw new HttpError(400, 'Нужен порядок треков');
    const now = playlistIds(id);
    const order = unique([...wanted.map(Number).filter((x) => now.includes(x)), ...now]);
    const move = q('UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND track_id = ?');
    transaction(() => { order.forEach((trackId, i) => move.run(i + 1, id, trackId)); touch(id); });
    send(res, 200, { ok: true });
  });

  route('GET', '/api/users/:name', async (req, res, p) => {
    const me = currentUser(req);
    const u = q('SELECT id, username, bio, created_at FROM users WHERE username = ?').get(decodeParam(p.name));
    if (!u || u.id === sc.ownerId) throw new HttpError(404, 'Пользователь не найден');
    const followers = q('SELECT COUNT(*) AS n FROM follows WHERE artist_id = ?').get(u.id).n;
    const following = me ? Boolean(q('SELECT 1 FROM follows WHERE follower_id = ? AND artist_id = ?').get(me.id, u.id)) : false;
    const tracks = q(`${TRACK_SELECT} WHERE t.user_id = ? ORDER BY t.created_at DESC LIMIT 500`).all(me?.id ?? 0, u.id).map(toTrack);
    send(res, 200, { user: { ...u, followers, following }, tracks });
  });

  route('POST', '/api/users/:name/follow', async (req, res, p) => {
    const me = requireUser(req);
    const u = q('SELECT id FROM users WHERE username = ?').get(decodeParam(p.name));
    if (!u) throw new HttpError(404, 'Пользователь не найден');
    if (u.id === me.id) throw new HttpError(400, 'Нельзя подписаться на себя');
    const { follow } = await readJson(req);
    if (follow === false) q('DELETE FROM follows WHERE follower_id = ? AND artist_id = ?').run(me.id, u.id);
    else q('INSERT OR IGNORE INTO follows (follower_id, artist_id, created_at) VALUES (?, ?, ?)').run(me.id, u.id, Date.now());
    send(res, 200, { following: follow !== false });
  });

  // ---------- Волна ----------
  const getSettings = (userId) =>
    q('SELECT discovery, underground, hide_explicit, private_mode, context, start_tags FROM wave_settings WHERE user_id = ?').get(userId)
    ?? { discovery: 0.5, underground: 0.5, hide_explicit: 0, private_mode: 0, context: 1, start_tags: '' };

  route('GET', '/api/wave/settings', async (req, res) => {
    const me = requireUser(req);
    const { n } = q('SELECT COUNT(*) AS n FROM reactions WHERE user_id = ? AND value > 0').get(me.id);
    // Есть ли волне из чего выбирать. Так страница открывается сразу, не дожидаясь ответа SoundCloud.
    const material = Boolean(q(`SELECT 1 FROM catalog t WHERE t.preview = 0 AND t.drm = 0
      AND (t.wave_ok = 1 OR t.id IN (SELECT track_id FROM events WHERE user_id = ?) OR t.id IN (SELECT track_id FROM reactions WHERE user_id = ? AND value > 0))
      AND t.id NOT IN (SELECT track_id FROM reactions WHERE user_id = ? AND value < 0) LIMIT 1`).get(me.id, me.id, me.id));
    send(res, 200, { settings: getSettings(me.id), likes: n, material: material || Boolean(sc.getLink(me.id)) });
  });

  route('PUT', '/api/wave/settings', async (req, res) => {
    const me = requireUser(req);
    const body = await readJson(req);
    const cur = getSettings(me.id);
    const unit = (x, d) => (x != null && Number.isFinite(Number(x)) ? Math.min(1, Math.max(0, Number(x))) : d);
    const next = {
      discovery: unit(body.discovery, cur.discovery),
      underground: unit(body.underground, cur.underground),
      hide_explicit: body.hide_explicit === undefined ? cur.hide_explicit : (body.hide_explicit ? 1 : 0),
      private_mode: body.private_mode === undefined ? cur.private_mode : (body.private_mode ? 1 : 0),
      context: body.context === undefined ? cur.context : (body.context ? 1 : 0),
    };
    q(`INSERT INTO wave_settings (user_id, discovery, underground, hide_explicit, private_mode, context) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET discovery = excluded.discovery, underground = excluded.underground,
       hide_explicit = excluded.hide_explicit, private_mode = excluded.private_mode, context = excluded.context`)
      .run(me.id, next.discovery, next.underground, next.hide_explicit, next.private_mode, next.context);
    send(res, 200, { settings: next });
  });

  // MVP: считаем на лету. При росте каталога — предрасчёт co-likes и кандидатов в фоне (см. README).
  // Смещение часового пояса клиента (как Date#getTimezoneOffset), нужно для «волны по контексту»
  const parseTz = (url) => {
    const tz = Number(url?.searchParams.get('tz'));
    return Number.isFinite(tz) && Math.abs(tz) <= 14 * 60 ? tz : 0;
  };
  const loadRecoInputs = (me, url) => {
    const since = Date.now() - 180 * 24 * 3600 * 1000;
    // Кандидаты: свои загрузки, «похожие» и лайки SoundCloud, плюс всё, что человек уже слушал.
    // Случайные результаты поиска в волну не попадают, пока их не включили.
    const tracks = q(`SELECT t.id, t.user_id, t.sc_id, t.sc_user_id, t.title, t.tags, t.explicit, t.features, t.created_at, t.duration,
                        t.ext_plays, t.preview, t.drm, COALESCE(t.artist_name, u.username) AS artist
                      FROM catalog t JOIN users u ON u.id = t.user_id
                      WHERE t.wave_ok = 1 OR t.id IN (SELECT track_id FROM reactions WHERE user_id = ?)
                        OR t.id IN (SELECT track_id FROM events WHERE user_id = ?)`).all(me.id, me.id)
      .map(({ sc_id, sc_user_id, ext_plays, ...r }) => ({ ...r, user_id: sc_user_id ? -sc_user_id : r.user_id, // у каждого артиста SoundCloud свой ключ
        ext_plays: sc_id ? ext_plays : undefined, tags: decodeTags(r.tags), explicit: Boolean(r.explicit), preview: Boolean(r.preview || r.drm),
        features: sanitizeFeatures(r.features, { includeWaveform: false }) }));
    const stats = new Map();
    for (const r of q(`SELECT track_id, SUM(type = 'play') AS plays, SUM(type = 'complete') AS completes,
                       SUM(type = 'skip') AS skips FROM events GROUP BY track_id`).all()) {
      stats.set(r.track_id, { plays: r.plays, completes: r.completes, skips: r.skips, likes: 0 });
    }
    const allLikes = q('SELECT user_id, track_id FROM reactions WHERE value = 1 AND track_id IN (SELECT id FROM catalog)').all();
    for (const l of allLikes) {
      const s = stats.get(l.track_id) ?? { plays: 0, completes: 0, skips: 0, likes: 0 };
      s.likes += 1;
      stats.set(l.track_id, s);
    }
    const settings = getSettings(me.id);
    const tagOverrides = new Map(q('SELECT tag, action FROM taste_tags WHERE user_id = ?').all(me.id).map((r) => [r.tag, r.action]));
    // жанры, выбранные при первом запуске, работают как «хочу больше», пока нет своих правок
    const startTags = parseTags(settings.start_tags ?? '').filter((tag) => !tagOverrides.has(tag));
    for (const tag of startTags) tagOverrides.set(tag, 'boost');
    const exclude = new Set(String(url?.searchParams.get('exclude') ?? '').split(',').map(Number).filter(Boolean));
    // 30-секундные отрывки Go+ и треки только для приложения SoundCloud в волну не ставим
    for (const t of tracks) if (t.preview) exclude.add(t.id);
    const reactions = q(`SELECT r.track_id, r.value, r.created_at FROM reactions r
                    LEFT JOIN taste_forgotten f ON f.user_id = r.user_id AND f.track_id = r.track_id
                    WHERE r.user_id = ? AND r.track_id IN (SELECT id FROM catalog) AND (f.created_at IS NULL OR r.created_at > f.created_at)`).all(me.id);
    const events = q('SELECT track_id, type, position, duration, created_at FROM events WHERE user_id = ? AND created_at > ? AND track_id IN (SELECT id FROM catalog)').all(me.id, since);
    const positive = new Set([...reactions.filter((r) => r.value > 0).map((r) => r.track_id),
      ...events.filter((e) => e.type === 'complete' || e.type === 'preview_complete').map((e) => e.track_id)]);
    return {
      userId: me.id,
      includeOwn: true,
      related: sc.relatedFor([...positive]),
      startTags,
      tracks,
      events,
      // оценки «забытых» треков не учитываются, пока человек не оценит трек заново
      reactions,
      allLikes,
      stats,
      follows: new Set(q('SELECT artist_id FROM follows WHERE follower_id = ?').all(me.id).map((r) => r.artist_id)),
      settings,
      tagOverrides,
      exclude,
      tzOffset: parseTz(url),
    };
  };
  const hydrate = (me, result) => ({
    items: result.items.map((it) => ({ track: toTrack(getTrack(it.track.id, me.id)), reasons: it.reasons, score: it.score })),
    profile: result.profile,
  });

  /**
   * Пополняет каталог перед подбором: «похожие» SoundCloud для того, что нравится в последнее время,
   * и лайки подключённого профиля. Ждём не дольше пары секунд — остальное догрузится к следующему разу.
   */
  async function feedWave(me) {
    const likesTask = sc.syncLikes(me.id).catch(() => null);
    const recent = q(`SELECT track_id AS id, MAX(at) AS at FROM (
        SELECT track_id, created_at AS at FROM reactions WHERE user_id = ? AND value > 0
        UNION ALL SELECT track_id, created_at FROM events WHERE user_id = ? AND type IN ('complete', 'preview_complete'))
      WHERE track_id IN (SELECT id FROM catalog WHERE sc_id IS NOT NULL) GROUP BY track_id ORDER BY at DESC LIMIT 40`).all(me.id, me.id);
    if (!recent.length && sc.getLink(me.id)) await Promise.race([likesTask, new Promise((r) => setTimeout(r, 8000))]);
    const seeds = recent.length ? recent : q(`SELECT track_id AS id FROM reactions WHERE user_id = ? AND value > 0
      AND track_id IN (SELECT id FROM catalog WHERE sc_id IS NOT NULL) ORDER BY created_at DESC LIMIT 40`).all(me.id);
    // три самых свежих и два случайных из недавних — волна не зацикливается на последнем треке
    const picks = seeds.slice(0, 3);
    const rest = seeds.slice(3);
    for (let i = 0; i < 2 && rest.length; i++) picks.push(rest.splice(Math.floor(Math.random() * rest.length), 1)[0]);
    const tasks = picks.map((p) => sc.expand(p.id).catch(() => 0));
    await Promise.race([Promise.all(tasks), new Promise((r) => setTimeout(r, 2500))]);
  }

  route('GET', '/api/wave', async (req, res, _p, url) => {
    const me = requireUser(req);
    const count = Math.min(30, Math.max(1, Number(url.searchParams.get('count')) || 10));
    await feedWave(me);
    send(res, 200, hydrate(me, recommend({ ...loadRecoInputs(me, url), count })));
  });

  route('GET', '/api/wave/mix', async (req, res, _p, url) => {
    const me = requireUser(req);
    await feedWave(me);
    const count = Math.min(20, Math.max(1, Math.trunc(Number(url.searchParams.get('count'))) || 8));
    const requested = Number(url.searchParams.get('anchor'));
    const anchor = Number.isSafeInteger(requested) && requested > 0 ? requested : null;
    const inputs = loadRecoInputs(me, url);
    if (anchor) inputs.exclude.add(anchor);
    send(res, 200, hydrate(me, mixWave({ ...inputs, count, anchor })), { 'Cache-Control': 'no-store' });
  });

  // Волна-мост: от одного тега к другому
  route('GET', '/api/wave/bridge', async (req, res, _p, url) => {
    const me = requireUser(req);
    const from = parseTags(url.searchParams.get('from'))[0];
    const to = parseTags(url.searchParams.get('to'))[0];
    if (!from || !to || from === to) throw new HttpError(400, 'Укажите два разных тега');
    const length = Math.min(30, Math.max(2, Number(url.searchParams.get('length')) || 8));
    // мосту нужны треки обоих настроений — чего мало в каталоге, добираем из SoundCloud
    const few = [from, to].filter((tag) => q('SELECT COUNT(*) AS n FROM catalog WHERE wave_ok = 1 AND tags LIKE ?').get(`%,${tag},%`).n < 8);
    if (few.length) await searchTags(few, abortOnClose(res)).catch(() => []);
    send(res, 200, hydrate(me, bridge({ ...loadRecoInputs(me, url), from, to, length })));
  });

  route('GET', '/api/tags', async (req, res) => {
    const counts = new Map();
    for (const r of q('SELECT tags FROM catalog').all()) {
      for (const t of decodeTags(r.tags)) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    send(res, 200, { tags: [...counts].sort((a, b) => b[1] - a[1]).map(([tag, count]) => ({ tag, count })) });
  });

  // ---------- Тепловая карта и лучший момент ----------
  // Клиент присылает реально прозвучавшие отрезки и точки перемотки (после ухода с трека).
  route('POST', '/api/tracks/:id/listen', async (req, res, p) => {
    const me = requireUser(req);
    const id = Number(p.id);
    const row = q('SELECT user_id, sc_id, duration FROM catalog WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, 'Трек не найден');
    if (getSettings(me.id).private_mode) return send(res, 202, { ok: true, stored: false });
    const body = await readJson(req);
    const duration = row.duration ?? Number(body.duration);
    if (!(duration > 0)) throw new HttpError(400, 'Неизвестна длительность');
    if (!row.duration && (row.sc_id || row.user_id === me.id)) q('UPDATE tracks SET duration = ? WHERE id = ?').run(duration, id);
    const segments = Array.isArray(body.segments) ? body.segments.slice(0, 200) : [];
    const seeks = Array.isArray(body.seeks) ? body.seeks.slice(0, 50) : [];
    const upsert = q(`INSERT INTO track_heat (track_id, bin, heard, seeks) VALUES (?, ?, ?, ?)
      ON CONFLICT (track_id, bin) DO UPDATE SET heard = heard + excluded.heard, seeks = seeks + excluded.seeks`);
    // каждый бин засчитывается одному слушателю максимум один раз за прослушивание
    for (const bin of segmentsToBins(segments, duration)) upsert.run(id, bin, 1, 0);
    const seekBins = new Set(seeks.map((t) => seekBin(Number(t), duration)).filter((b) => b !== null));
    for (const bin of seekBins) upsert.run(id, bin, 0, 1);
    send(res, 201, { ok: true });
  });

  route('GET', '/api/tracks/:id/heat', async (req, res, p) => {
    const row = getTrack(Number(p.id));
    const heat = loadHeat(row.id);
    send(res, 200, { heat, moment: bestMoment(heat, row.duration, row.energy_peak) });
  });

  // ---------- Прозрачный вкус ----------
  route('GET', '/api/taste', async (req, res, _p, url) => {
    const me = requireUser(req);
    const inputs = loadRecoInputs(me, url);
    const ctx = buildContext(inputs);
    const profile = describeProfile(ctx);
    profile.influences = profile.influences.map((i) => ({ ...i, track: toTrack(getTrack(i.track_id, me.id)) }));
    // Вкус по времени суток: середины слотов «ночь / утро / день / вечер», будни и выходные
    const now = Date.now();
    profile.bySlot = [];
    for (const weekend of [false, true]) {
      for (const hour of [3, 9, 15, 21]) {
        const cs = buildContextSignals({ events: inputs.events, reactions: inputs.reactions, now, target: { hour, weekend }, tzOffset: inputs.tzOffset });
        const tags = applyTagOverrides(buildProfiles(cs.signal, ctx.trackById).tags, inputs.tagOverrides);
        const sound = buildSoundProfile(cs.signal, ctx.trackById).like;
        profile.bySlot.push({
          hour, weekend, confidence: Math.round(cs.confidence * 100) / 100,
          topTags: [...tags].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 4),
          sound: sound ? describeSound(sound) : null,
        });
      }
    }
    send(res, 200, {
      profile,
      overrides: [...inputs.tagOverrides].map(([tag, action]) => ({ tag, action })),
      settings: inputs.settings,
    });
  });

  route('PUT', '/api/taste/tags', async (req, res) => {
    const me = requireUser(req);
    const { tag: rawTag, action } = await readJson(req);
    const tag = parseTags(rawTag)[0];
    if (!tag) throw new HttpError(400, 'Укажите тег');
    if (action == null) q('DELETE FROM taste_tags WHERE user_id = ? AND tag = ?').run(me.id, tag);
    else if (!TASTE_ACTIONS.has(action)) throw new HttpError(400, 'Действие: forget, boost или block');
    else q(`INSERT INTO taste_tags (user_id, tag, action, created_at) VALUES (?, ?, ?, ?)
            ON CONFLICT (user_id, tag) DO UPDATE SET action = excluded.action, created_at = excluded.created_at`)
      .run(me.id, tag, action, Date.now());
    send(res, 200, { ok: true });
  });

  // «Забыть трек»: волна перестаёт на него опираться. История прослушиваний стирается,
  // а лайк остаётся в «Мне нравится» — коллекцию человек не теряет.
  route('DELETE', '/api/taste/tracks/:id', async (req, res, p) => {
    const me = requireUser(req);
    const id = Number(p.id);
    getTrack(id);
    q('DELETE FROM events WHERE user_id = ? AND track_id = ?').run(me.id, id);
    q(`INSERT INTO taste_forgotten (user_id, track_id, created_at) VALUES (?, ?, ?)
       ON CONFLICT (user_id, track_id) DO UPDATE SET created_at = excluded.created_at`).run(me.id, id, Date.now() + 1);
    send(res, 200, { ok: true });
  });

  // ---------- static ----------
  const serveStatic = (req, res, pathname) => {
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch { throw new HttpError(400, 'Некорректный адрес'); }
    let file = path.normalize(path.join(PUBLIC_DIR, decoded));
    if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(403, 'Запрещено');
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC_DIR, 'index.html');
    const ext = path.extname(file);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; media-src 'self' blob:; img-src 'self' data: https://*.sndcdn.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    res.writeHead(200, {
      'Content-Type': STATIC_TYPES[ext] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      // код приложения всегда перепроверяется — обновления видны сразу; иконки можно кэшировать
      'Cache-Control': ext === '.png' || ext === '.svg' ? 'public, max-age=86400' : 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    sendFile(res, file);
  };

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      res.setHeader('Cache-Control', 'no-store');
      try { url = new URL(req.url, 'http://localhost'); }
      catch { throw new HttpError(400, 'Некорректный адрес'); }
      if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin &&
          req.headers.origin !== (isHttps(req) ? 'https://' : 'http://') + req.headers.host) {
        throw new HttpError(403, 'Запрос не со страницы NEYAMI.');
      }
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Метод не поддерживается');
        return serveStatic(req, res, url.pathname);
      }
      if (!PUBLIC_API.has(url.pathname)) requireUser(req);
      for (const r of routes) {
        const m = r.method === req.method && r.re.exec(url.pathname);
        if (m) {
          const params = Object.fromEntries(r.keys.map((k, i) => [k, m[i + 1]]));
          return await r.handler(req, res, params, url);
        }
      }
      throw new HttpError(404, 'Не найдено');
    } catch (err) {
      const known = err instanceof HttpError || err instanceof ScError;
      if (!known && err?.name !== 'AbortError') console.error(err);
      if (!res.headersSent && !res.destroyed) {
        const tooBig = err.status === 413;
        send(res, err.status ?? 500, { error: known ? err.message : 'Внутренняя ошибка' }, tooBig ? { Connection: 'close' } : {});
        // остаток слишком большого запроса недолго принимаем впустую: иначе клиент увидит обрыв, а не причину
        if (tooBig) { req.resume(); setTimeout(() => req.destroy(), 2000).unref(); }
      }
      else res.destroy();
    }
  });
  server.on('close', () => db.close());
  return server;
}
