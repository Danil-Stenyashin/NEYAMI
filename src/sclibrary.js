// SoundCloud внутри библиотеки NEYAMI: треки попадают в общий каталог, звук кешируется на диске,
// «похожие треки» SoundCloud питают волну, а лайки профиля становятся лайками в NEYAMI.
import fs from 'node:fs';
import path from 'node:path';
import { encodeTags } from './db.js';
import { ScError } from './scapi.js';

const HOUR = 3_600_000;
export const SC_USER = '~soundcloud';

export function createScLibrary({ db, api, uploadsDir, cacheLimit = 3 * 1024 ** 3, fallback = null }) {
  const q = (sql) => db.prepare(sql);
  const cacheDir = path.join(uploadsDir, 'sc');
  fs.mkdirSync(cacheDir, { recursive: true });

  // Системный автор для всех треков SoundCloud. В него нельзя войти: у пароля нет схемы.
  let ownerId = q('SELECT id FROM users WHERE username = ?').get(SC_USER)?.id;
  if (!ownerId) {
    ownerId = Number(q("INSERT INTO users (username, pass_hash, bio, created_at) VALUES (?, '!', 'SoundCloud', ?)")
      .run(SC_USER, Date.now()).lastInsertRowid);
  }

  const insert = q(`INSERT INTO tracks (user_id, title, description, tags, explicit, file, mime, size, duration, created_at,
      source, source_url, sc_id, sc_user_id, artist_name, artwork, ext_plays, wave_ok, preview, drm)
    VALUES (?, ?, '', ?, 0, ?, 'audio/mpeg', 0, ?, ?, 'soundcloud', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (sc_id) WHERE sc_id IS NOT NULL DO UPDATE SET title = excluded.title, tags = excluded.tags,
      duration = COALESCE(excluded.duration, duration), source_url = excluded.source_url, sc_user_id = excluded.sc_user_id,
      artist_name = excluded.artist_name, artwork = excluded.artwork, ext_plays = excluded.ext_plays,
      wave_ok = MAX(wave_ok, excluded.wave_ok), preview = excluded.preview, drm = excluded.drm
    RETURNING id`);

  /** Сохраняет треки в каталоге и возвращает их id в том же порядке. Недоступные пропускаются. */
  function upsert(tracks, { wave = false } = {}) {
    const ids = [];
    db.exec('BEGIN');
    try {
      for (const t of tracks) {
        if (!t || t.blocked) continue;
        const row = insert.get(ownerId, t.title, encodeTags(t.tags), 'sc/' + t.sc_id, t.duration, t.created_at,
          t.link, t.sc_id, t.sc_user_id, t.artist, t.artwork, t.plays, wave && !t.preview && !t.drm ? 1 : 0, t.preview ? 1 : 0, t.drm ? 1 : 0);
        ids.push(row.id);
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return ids;
  }

  // ---------- кеш звука ----------
  const pending = new Map();
  let cacheBytes = 0;
  for (const name of fs.readdirSync(cacheDir)) {
    try {
      if (name.endsWith('.part')) fs.rmSync(path.join(cacheDir, name)); // недокачанное, если приложение закрыли посередине
      else cacheBytes += fs.statSync(path.join(cacheDir, name)).size;
    } catch { /* removed */ }
  }
  function evict(keep) {
    if (cacheBytes <= cacheLimit) return;
    const files = fs.readdirSync(cacheDir).map((name) => {
      try { const s = fs.statSync(path.join(cacheDir, name)); return { name, size: s.size, used: s.mtimeMs }; } catch { return null; }
    }).filter(Boolean).sort((a, b) => a.used - b.used);
    for (const f of files) {
      if (cacheBytes <= cacheLimit * 0.9) break;
      if ('sc/' + f.name === keep) continue;
      try {
        fs.rmSync(path.join(cacheDir, f.name));
        cacheBytes -= f.size;
        q("UPDATE tracks SET size = 0, file = 'sc/' || sc_id WHERE file = ?").run('sc/' + f.name);
      } catch { /* файл сейчас играет — удалим в следующий раз */ }
    }
  }

  /** Гарантирует, что звук трека лежит в кеше. → { file, mime, size } */
  function ensureAudio(row) {
    const current = path.join(uploadsDir, row.file);
    if (row.size > 0 && fs.existsSync(current)) {
      const t = new Date();
      fs.utimes(current, t, t, () => {}); // для вытеснения самых давних
      return Promise.resolve({ file: row.file, mime: row.mime, size: row.size });
    }
    if (pending.has(row.sc_id)) return pending.get(row.sc_id);
    const task = (async () => {
      let audio;
      try {
        audio = await api.audio(row.sc_id);
      } catch (e) {
        if (!fallback || !row.source_url || e.status === 451) throw e;
        try {
          const data = await fallback(row.source_url);
          audio = { data, mime: sniff(data), ext: { 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/aac': 'aac', 'audio/mpeg': 'mp3' }[sniff(data)] };
        } catch { throw e; }
      }
      const file = `sc/${row.sc_id}.${audio.ext}`;
      const tmp = path.join(uploadsDir, file + '.part');
      fs.writeFileSync(tmp, audio.data);
      fs.renameSync(tmp, path.join(uploadsDir, file));
      cacheBytes += audio.data.length;
      q('UPDATE tracks SET file = ?, mime = ?, size = ?, preview = ? WHERE id = ?')
        .run(file, audio.mime, audio.data.length, audio.preview ? 1 : 0, row.id);
      evict(file);
      return { file, mime: audio.mime, size: audio.data.length };
    })();
    pending.set(row.sc_id, task);
    task.finally(() => pending.delete(row.sc_id)).catch(() => {});
    return task;
  }

  // ---------- похожие треки ----------
  const saveEdge = q(`INSERT INTO sc_related (track_id, related_id, rank) VALUES (?, ?, ?)
    ON CONFLICT (track_id, related_id) DO UPDATE SET rank = excluded.rank`);
  const expanding = new Map();
  /** Подтягивает «похожие» для трека, не чаще раза в 12 часов. */
  function expand(trackId, { force = false } = {}) {
    const row = q('SELECT id, sc_id FROM tracks WHERE id = ? AND sc_id IS NOT NULL').get(trackId);
    if (!row) return Promise.resolve(0);
    const done = q('SELECT fetched_at FROM sc_expanded WHERE track_id = ?').get(trackId);
    if (!force && done && Date.now() - done.fetched_at < 12 * HOUR) return Promise.resolve(0);
    if (expanding.has(trackId)) return expanding.get(trackId);
    const task = api.related(row.sc_id).then((list) => {
      const ids = upsert(list, { wave: true });
      ids.forEach((id, rank) => { if (id !== trackId) saveEdge.run(trackId, id, rank); });
      q(`INSERT INTO sc_expanded (track_id, fetched_at) VALUES (?, ?)
         ON CONFLICT (track_id) DO UPDATE SET fetched_at = excluded.fetched_at`).run(trackId, Date.now());
      return ids.length;
    }).finally(() => expanding.delete(trackId));
    expanding.set(trackId, task);
    return task;
  }

  /** Граф «похоже на»: кандидат → [[seedId, rank]] для положительных сигналов слушателя. */
  function relatedFor(seedIds) {
    const map = new Map();
    if (!seedIds.length) return map;
    const rows = q(`SELECT track_id, related_id, rank FROM sc_related WHERE track_id IN (${seedIds.map(() => '?').join(',')})`).all(...seedIds);
    for (const r of rows) {
      if (!map.has(r.related_id)) map.set(r.related_id, []);
      map.get(r.related_id).push([r.track_id, r.rank]);
    }
    return map;
  }

  // ---------- профиль слушателя ----------
  const getLink = (userId) => q('SELECT slug, sc_user_id, name, synced_at FROM sc_links WHERE user_id = ?').get(userId) ?? null;
  async function link(userId, slug) {
    const user = await api.user(slug);
    q(`INSERT INTO sc_links (user_id, slug, sc_user_id, name, synced_at) VALUES (?, ?, ?, ?, 0)
       ON CONFLICT (user_id) DO UPDATE SET slug = excluded.slug, sc_user_id = excluded.sc_user_id, name = excluded.name, synced_at = 0`)
      .run(userId, user.slug, user.id, user.name);
    return { ...getLink(userId), avatar: user.avatar };
  }
  function unlink(userId) { q('DELETE FROM sc_links WHERE user_id = ?').run(userId); }

  const syncing = new Map();
  /** Лайки профиля → лайки NEYAMI (до 500 последних). Дизлайки и снятые в NEYAMI лайки не трогаем. */
  function syncLikes(userId, { force = false } = {}) {
    const linked = getLink(userId);
    if (!linked) return Promise.resolve({ added: 0 });
    if (!force && Date.now() - linked.synced_at < 30 * 60_000) return Promise.resolve({ added: 0, fresh: true });
    const key = `${userId}:${linked.sc_user_id}`; // сменили профиль — старая загрузка новой не мешает
    if (syncing.has(key)) return syncing.get(key);
    const task = (async () => {
      const liked = [];
      let next = null;
      for (let pageNo = 0; pageNo < 10; pageNo++) {
        const page = await api.likes(linked.sc_user_id, { next });
        liked.push(...page.items);
        next = page.next;
        if (!next) break;
      }
      if (getLink(userId)?.sc_user_id !== linked.sc_user_id) return { added: 0 }; // пока грузились лайки, профиль сменили или отключили
      const usable = liked.filter((t) => t && !t.blocked); // upsert пропускает недоступные — индексы должны совпасть
      const ids = upsert(usable, { wave: true });
      const add = q(`INSERT INTO reactions (user_id, track_id, value, created_at) VALUES (?, ?, 1, ?)
                     ON CONFLICT (user_id, track_id) DO NOTHING`);
      let added = 0;
      const known = new Set(q('SELECT track_id FROM sc_imported WHERE user_id = ?').all(userId).map((r) => r.track_id));
      const mark = q('INSERT OR IGNORE INTO sc_imported (user_id, track_id) VALUES (?, ?)');
      db.exec('BEGIN');
      try {
        ids.forEach((id, i) => {
          if (known.has(id)) return; // однажды импортированный и снятый в NEYAMI лайк не возвращаем
          added += Number(add.run(userId, id, usable[i].liked_at ?? Date.now() - i * 1000).changes);
          mark.run(userId, id);
        });
        q('UPDATE sc_links SET synced_at = ? WHERE user_id = ? AND sc_user_id = ?').run(Date.now(), userId, linked.sc_user_id);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return { added, total: ids.length };
    })().finally(() => syncing.delete(key));
    syncing.set(key, task);
    return task;
  }
  return { api, ownerId, upsert, ensureAudio, expand, relatedFor, getLink, link, unlink, syncLikes,
    cacheInfo: () => ({ bytes: cacheBytes, limit: cacheLimit }) };
}

export function sniff(audio) {
  if (audio.toString('ascii', 4, 8) === 'ftyp') return 'audio/mp4';
  if (audio.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg';
  if (audio[0] === 0xff && (audio[1] & 0xf6) === 0xf0) return 'audio/aac'; // ADTS
  return 'audio/mpeg';
}

export { ScError };
