import { createDownloader, profileName } from './ytdlp.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb, parseTags, encodeTags, decodeTags } from './db.js';
import { hashPassword, verifyPassword, newToken, parseCookies } from './auth.js';
import { CALLBACK, SoundCloudError, soundCloudHeaders, createSoundCloud } from './soundcloud.js';
import { createDesktopBroker, DESKTOP_SC } from './soundcloud-desktop.js';
import { recommend, bridge, mixWave, buildContext, describeProfile, buildContextSignals, buildProfiles, applyTagOverrides, buildSoundProfile } from './recommender.js';
import { sanitizeFeatures, describeSound } from './sound.js';
import { BINS, bestMoment, segmentsToBins, seekBin } from './moments.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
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
const REPORT_REASONS = new Set(['copyright', 'illegal', 'spam', 'impersonation']);

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function createApp({ dataDir = path.join(ROOT, 'data'), soundCloud = createSoundCloud(), desktopBrokerEnabled = false, downloader = createDownloader() } = {}) {
  const desktopBroker = desktopBrokerEnabled && soundCloud.configured ? createDesktopBroker({ soundCloud, origin: soundCloud.origin }) : null;
  const uploadsDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const db = openDb(path.join(dataDir, 'neyami.db'));
  const q = (sql) => db.prepare(sql);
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
    WHERE size > 0 AND mime LIKE 'audio/%' AND COALESCE(source, '') <> 'archive'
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
      if (size > limit) { reject(new HttpError(413, 'Слишком большой запрос')); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'Некорректный JSON')); }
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

  const startSession = (req, res, userId, user) => {
    const previous = parseCookies(req.headers.cookie).sid;
    if (previous) { soundCloud.forget(previous); q('DELETE FROM sessions WHERE token = ?').run(previous); }
    const token = newToken();
    q('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)').run(token, userId, Date.now());
    send(res, 200, { user }, {
      'Set-Cookie': `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL / 1000}${isHttps(req) ? '; Secure' : ''}`,
    });
  };

  const TRACK_SELECT = `
    SELECT t.id, t.user_id, t.title, t.file, t.description, t.tags, t.explicit, t.duration, t.energy_peak, t.features, t.created_at,
           u.username AS artist,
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

  const toTrack = (r) => ({
    moment: bestMoment(loadHeat(r.id), r.duration, r.energy_peak),
    id: r.id, version: r.file.split('.')[0], title: r.title, description: r.description, tags: decodeTags(r.tags),
    explicit: Boolean(r.explicit), duration: r.duration, created_at: r.created_at,
    artist: { id: r.user_id, username: r.artist },
    likes: r.likes, plays: r.plays, my_reaction: r.my_reaction,
    features: sanitizeFeatures(r.features),
  });

  const getTrack = (id, viewerId = 0) => {
    const row = q(`${TRACK_SELECT} WHERE t.id = ?`).get(viewerId, id);
    if (!row) throw new HttpError(404, 'Трек не найден');
    return row;
  };

  // ---------- routes ----------
  const routes = [];
  const route = (method, pattern, handler) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    routes.push({ method, re, keys, handler });
  };

  route('POST', '/api/register', async (req, res) => {
    const { username, password } = await readJson(req);
    const name = String(username ?? '').trim();
    if (typeof username !== 'string' || typeof password !== 'string') throw new HttpError(400, 'Введите имя и пароль');
    if (!/^[\p{L}\p{N}_.-]{3,32}$/u.test(name)) throw new HttpError(400, 'Имя: 3–32 символа, буквы, цифры, _ . -');
    if (String(password ?? '').length < 8) throw new HttpError(400, 'Пароль — минимум 8 символов');
    if (q('SELECT 1 FROM users WHERE fold(username) = fold(?)').get(name)) throw new HttpError(409, 'Имя уже занято');
    const { lastInsertRowid } = q('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)')
      .run(name, hashPassword(String(password)), Date.now());
    startSession(req, res, Number(lastInsertRowid), { id: Number(lastInsertRowid), username: name });
  });

  route('POST', '/api/login', async (req, res) => {
    const { username, password } = await readJson(req);
    const name = String(username ?? '').trim();
    const row = q('SELECT id, username, pass_hash FROM active_users WHERE fold(username) = fold(?) ORDER BY username = ? COLLATE BINARY DESC LIMIT 1').get(name, name);
    if (typeof username !== 'string' || typeof password !== 'string' || !row || !verifyPassword(password, row.pass_hash)) throw new HttpError(401, 'Неверное имя или пароль');
    startSession(req, res, row.id, { id: row.id, username: row.username });
  });

  route('POST', '/api/logout', async (req, res) => {
    const token = parseCookies(req.headers.cookie).sid;
    if (token) { soundCloud.forget(token); q('DELETE FROM sessions WHERE token = ?').run(token); }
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
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  });

  // yt-dlp runs only for requests from the local NEYAMI window.
  const profileFile = path.join(dataDir, 'soundcloud-profile.txt');
  let publicProfile = '';
  try { publicProfile = profileName(fs.readFileSync(profileFile, 'utf8')); } catch { /* first launch */ }
  for (const action of ['search', 'download', 'profile', 'library']) {
    route('POST', '/api/local-sc/' + action, async (req, res) => {
      if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
          !/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(req.headers.host) ||
          req.headers.origin !== 'http://' + req.headers.host || req.headers['x-forwarded-for'] ||
          req.headers['content-type'] !== 'application/json') throw new HttpError(403, 'Поиск через yt-dlp доступен только на этом компьютере.');
      const body = await readJson(req, 2048);
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      if (action === 'profile') {
        if (body?.profile !== undefined) {
          const slug = body.profile === '' ? '' : profileName(body.profile);
          fs.writeFileSync(profileFile, slug, { mode: 0o600 });
          publicProfile = slug;
        }
        return send(res, 200, { profile: publicProfile });
      }
      if (action === 'library') return send(res, 200, await downloader.library(body?.profile, body?.section, body?.offset, controller.signal));
      if (action === 'search') return send(res, 200, { items: await downloader.search(body?.q, controller.signal) });
      requireUser(req);
      if (body?.authorized !== true) throw new HttpError(400, 'Подтвердите права на запись');
      const audio = await downloader.download(body.link, controller.signal);
      const type = audio.toString('ascii', 0, 4) === 'RIFF' ? 'audio/wav'
        : audio.toString('ascii', 4, 8) === 'ftyp' ? 'audio/mp4'
        : audio.toString('ascii', 0, 4) === 'OggS' ? 'audio/ogg'
        : audio[0] === 255 && (audio[1] & 246) === 240 ? 'audio/aac' : 'audio/mpeg';
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': audio.length, 'X-Content-Type-Options': 'nosniff' });
      res.end(audio);
    });
  }

  // Private catalog only: no media payloads, tokens stay in the server session.
  const scSession = (req) => {
    requireUser(req);
    return parseCookies(req.headers.cookie).sid;
  };
  const scSend = (res, body) => send(res, 200, body, soundCloudHeaders());
  route('GET', '/api/soundcloud/status', (req, res) => scSend(res, soundCloud.status(req, scSession(req))));
  route('POST', '/api/soundcloud/connect', (req, res) => scSend(res, { url: soundCloud.begin(req, scSession(req)) }));
  route('GET', CALLBACK, async (req, res, _params, url) => {
    if (desktopBroker && await desktopBroker.callback(req, res, url.searchParams)) return;
    const sid = currentUser(req) ? parseCookies(req.headers.cookie).sid : null;
    const outcome = sid ? await soundCloud.callback(req, sid, url.searchParams) : 'expired';
    res.writeHead(303, { ...soundCloudHeaders(), Location: '/#/sources?connection=' + outcome });
    res.end();
  });
  route('GET', '/api/soundcloud/items/:key', async (req, res, params, url) => {
    scSend(res, await soundCloud.items(req, scSession(req), params.key, url.searchParams.get('cursor'), url.searchParams.get('q')));
  });
  route('POST', '/api/soundcloud/disconnect', async (req, res) => {
    scSend(res, await soundCloud.disconnect(req, scSession(req)));
  });

  route('GET', '/api/me', async (req, res) => send(res, 200, { user: currentUser(req) }));

  // Лента / поиск. Сортировка только по времени или по явным метрикам — никакой скрытой «выдачи».
  route('GET', '/api/tracks', async (req, res, _p, url) => {
    const me = currentUser(req);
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
    const user = url.searchParams.get('user');
    if (user) { where.push('u.username = ?'); args.push(user); }
    if (url.searchParams.get('feed') === 'following' && me) {
      where.push('t.user_id IN (SELECT artist_id FROM follows WHERE follower_id = ?)');
      args.push(me.id);
    }
    const order = url.searchParams.get('sort') === 'top' ? 'likes DESC, t.created_at DESC' : 't.created_at DESC';
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
    const rows = q(`${TRACK_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                    ORDER BY ${order} LIMIT ${limit}`).all(...args);
    send(res, 200, { tracks: rows.map(toTrack) });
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
        if (total > MAX_UPLOAD) { req.destroy(); fail(new HttpError(413, 'Файл больше 100 МБ')); }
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
    const row = q('SELECT file, mime FROM catalog WHERE id = ?').get(Number(p.id));
    if (!row) throw new HttpError(404, 'Трек не найден');
    const version = new URL(req.url, 'http://localhost').searchParams.get('v');
    if (version && version !== row.file.split('.')[0]) throw new HttpError(404, 'Запись изменилась');
    const filePath = path.join(uploadsDir, row.file);
    const { size } = fs.statSync(filePath);
    const base = { 'Content-Type': row.mime, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff',
                   'Cache-Control': 'private, max-age=3600' };
    const range = req.headers.range;
    if (!range) {
      res.writeHead(200, { ...base, 'Content-Length': size });
      return fs.createReadStream(filePath).pipe(res);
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
    fs.createReadStream(filePath, { start, end }).pipe(res);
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

  route('GET', '/api/users/:name', async (req, res, p) => {
    const me = currentUser(req);
    const u = q('SELECT id, username, bio, created_at FROM users WHERE username = ?').get(decodeURIComponent(p.name));
    if (!u) throw new HttpError(404, 'Пользователь не найден');
    const followers = q('SELECT COUNT(*) AS n FROM follows WHERE artist_id = ?').get(u.id).n;
    const following = me ? Boolean(q('SELECT 1 FROM follows WHERE follower_id = ? AND artist_id = ?').get(me.id, u.id)) : false;
    const tracks = q(`${TRACK_SELECT} WHERE t.user_id = ? ORDER BY t.created_at DESC`).all(me?.id ?? 0, u.id).map(toTrack);
    send(res, 200, { user: { ...u, followers, following }, tracks });
  });

  route('POST', '/api/users/:name/follow', async (req, res, p) => {
    const me = requireUser(req);
    const u = q('SELECT id FROM users WHERE username = ?').get(decodeURIComponent(p.name));
    if (!u) throw new HttpError(404, 'Пользователь не найден');
    if (u.id === me.id) throw new HttpError(400, 'Нельзя подписаться на себя');
    const { follow } = await readJson(req);
    if (follow === false) q('DELETE FROM follows WHERE follower_id = ? AND artist_id = ?').run(me.id, u.id);
    else q('INSERT OR IGNORE INTO follows (follower_id, artist_id, created_at) VALUES (?, ?, ?)').run(me.id, u.id, Date.now());
    send(res, 200, { following: follow !== false });
  });

  // ---------- Волна ----------
  const getSettings = (userId) =>
    q('SELECT discovery, underground, hide_explicit, private_mode, context FROM wave_settings WHERE user_id = ?').get(userId)
    ?? { discovery: 0.5, underground: 0.5, hide_explicit: 0, private_mode: 0, context: 1 };

  route('GET', '/api/wave/settings', async (req, res) => send(res, 200, { settings: getSettings(requireUser(req).id) }));

  route('PUT', '/api/wave/settings', async (req, res) => {
    const me = requireUser(req);
    const body = await readJson(req);
    const cur = getSettings(me.id);
    const unit = (x, d) => (Number.isFinite(Number(x)) ? Math.min(1, Math.max(0, Number(x))) : d);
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
    const tracks = q(`SELECT t.id, t.user_id, t.title, t.tags, t.explicit, t.features, t.created_at, u.username AS artist
                      FROM catalog t JOIN users u ON u.id = t.user_id`).all()
      .map((r) => ({ ...r, tags: decodeTags(r.tags), explicit: Boolean(r.explicit), features: sanitizeFeatures(r.features, { includeWaveform: false }) }));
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
    return {
      userId: me.id,
      includeOwn: true,
      tracks,
      events: q('SELECT track_id, type, position, duration, created_at FROM events WHERE user_id = ? AND created_at > ? AND track_id IN (SELECT id FROM catalog)').all(me.id, since),
      // оценки «забытых» треков не учитываются, пока человек не оценит трек заново
      reactions: q(`SELECT r.track_id, r.value, r.created_at FROM reactions r
                    LEFT JOIN taste_forgotten f ON f.user_id = r.user_id AND f.track_id = r.track_id
                    WHERE r.user_id = ? AND r.track_id IN (SELECT id FROM catalog) AND (f.created_at IS NULL OR r.created_at > f.created_at)`).all(me.id),
      allLikes,
      stats,
      follows: new Set(q('SELECT artist_id FROM follows WHERE follower_id = ?').all(me.id).map((r) => r.artist_id)),
      settings: getSettings(me.id),
      tagOverrides: new Map(q('SELECT tag, action FROM taste_tags WHERE user_id = ?').all(me.id).map((r) => [r.tag, r.action])),
      exclude: new Set(String(url?.searchParams.get('exclude') ?? '').split(',').map(Number).filter(Boolean)),
      tzOffset: parseTz(url),
    };
  };
  const hydrate = (me, result) => ({
    items: result.items.map((it) => ({ track: toTrack(getTrack(it.track.id, me.id)), reasons: it.reasons, score: it.score })),
    profile: result.profile,
  });

  route('GET', '/api/wave', async (req, res, _p, url) => {
    const me = requireUser(req);
    const count = Math.min(30, Math.max(1, Number(url.searchParams.get('count')) || 10));
    send(res, 200, hydrate(me, recommend({ ...loadRecoInputs(me, url), count })));
  });

  route('GET', '/api/wave/mix', async (req, res, _p, url) => {
    const me = requireUser(req);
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
    const row = q('SELECT duration FROM catalog WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, 'Трек не найден');
    if (getSettings(me.id).private_mode) return send(res, 202, { ok: true, stored: false });
    const body = await readJson(req);
    const duration = row.duration ?? Number(body.duration);
    if (!(duration > 0)) throw new HttpError(400, 'Неизвестна длительность');
    if (!row.duration) q('UPDATE tracks SET duration = ? WHERE id = ?').run(duration, id);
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
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-src https://w.soundcloud.com; media-src 'self' blob:; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    res.writeHead(200, {
      'Content-Type': STATIC_TYPES[ext] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      // код приложения всегда перепроверяется — обновления видны сразу; иконки можно кэшировать
      'Cache-Control': ext === '.png' || ext === '.svg' ? 'public, max-age=86400' : 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  };

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      res.setHeader('Cache-Control', 'no-store');
      try { url = new URL(req.url, 'http://localhost'); }
      catch { throw new HttpError(400, 'Некорректный адрес'); }
      if (!url.pathname.startsWith('/api/soundcloud/') && !['GET', 'HEAD'].includes(req.method) && req.headers.origin &&
          req.headers.origin !== (isHttps(req) ? 'https://' : 'http://') + req.headers.host) {
        throw new HttpError(403, 'Запрос не со страницы NEYAMI.');
      }
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Метод не поддерживается');
        return serveStatic(req, res, url.pathname);
      }
      if (url.pathname.startsWith(DESKTOP_SC)) {
        if (!desktopBroker) throw new HttpError(503, 'Сервер подключения настольного NEYAMI не настроен.');
        return await desktopBroker.handle(req, res, url, readJson, send);
      }
      for (const r of routes) {
        const m = r.method === req.method && r.re.exec(url.pathname);
        if (m) {
          const params = Object.fromEntries(r.keys.map((k, i) => [k, m[i + 1]]));
          return await r.handler(req, res, params, url);
        }
      }
      throw new HttpError(404, 'Не найдено');
    } catch (err) {
      const known = err instanceof HttpError || err instanceof SoundCloudError;
      if (!known) console.error(err);
      if (!res.headersSent) send(res, err.status ?? 500, { error: known ? err.message : 'Внутренняя ошибка' },
        url?.pathname.startsWith('/api/soundcloud/') ? soundCloudHeaders() : {});
      else res.destroy();
    }
  });
  server.on('close', () => { desktopBroker?.close(); soundCloud.close(); db.close(); });
  return server;
}
