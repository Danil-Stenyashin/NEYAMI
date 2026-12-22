// SoundCloud без ключей разработчика: тот же публичный API, которым пользуется сайт soundcloud.com.
// client_id берётся со страницы сайта и обновляется сам, когда SoundCloud его меняет.
// Здесь только чтение публичных данных: поиск, ссылки, профили, лайки, плейлисты, похожие треки и звук.
import fs from 'node:fs';
import path from 'node:path';
import { remuxFragmented, parsePlaylist } from './mp4.js';

export const SITE = 'https://soundcloud.com';
export const API = 'https://api-v2.soundcloud.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const MAX_AUDIO = 150 * 1024 * 1024;
const RESERVED = /^(you|discover|settings|search|upload|pages|stream|charts|feed|messages|notifications|people|tags|terms-of-use|jobs|imprint|mobile|popular|signin|logout|tracks|sets|playlists)$/i;

export class ScError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const mediaHost = (host) => /(^|\.)sndcdn\.com$/.test(host) || /(^|\.)soundcloud\.cloud$/.test(host) || /(^|\.)soundcloud\.com$/.test(host);

/** Ссылка на SoundCloud → канонический адрес без параметров, либо null. */
export function scUrl(input) {
  try {
    const u = new URL(String(input).trim());
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password ||
        !['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com', 'on.soundcloud.com'].includes(u.hostname)) return null;
    if (u.hostname === 'on.soundcloud.com') return /^\/[\w-]+\/?$/.test(u.pathname) ? 'https://on.soundcloud.com' + u.pathname.replace(/\/$/, '') : null;
    const parts = u.pathname.split('/').filter(Boolean);
    if (!parts.length || parts.length > 3 || RESERVED.test(parts[0]) || !parts.every((p) => /^[\w.-]{1,120}$/.test(p))) return null;
    const secret = u.searchParams.get('secret_token');
    return SITE + '/' + parts.join('/') + (secret && /^s-[\w-]+$/.test(secret) ? '?secret_token=' + secret : '');
  } catch { return null; }
}

/** Профиль: «https://soundcloud.com/name», «soundcloud.com/name/likes» или просто «name». */
export function profileSlug(value) {
  const m = typeof value === 'string' && /^(?:(?:https?:\/\/)?(?:(?:www|m)\.)?soundcloud\.com\/)?([a-z0-9_-]{1,100})(?:\/(?:likes|sets|tracks|popular-tracks|albums|reposts)?)?\/?(?:[?#].*)?$/i.exec(value.trim());
  if (!m || RESERVED.test(m[1])) throw new ScError(400, 'Укажите ссылку на профиль SoundCloud, например soundcloud.com/имя');
  return m[1].toLowerCase();
}

// составные жанры SoundCloud, которые нельзя резать по «&» и «and»
const GENRE_ALIASES = [[/\bdrum\s*(?:&|and|'?n'?)\s*bass\b/gi, 'drum-and-bass'], [/\bd\s*&\s*b\b/gi, 'drum-and-bass'],
  [/\br\s*&\s*b\b/gi, 'rnb'], [/\blo[\s-]fi\b/gi, 'lofi']];
const TAG_ALIASES = { 'lo-fi': 'lofi', 'drum-n-bass': 'drum-and-bass', drumandbass: 'drum-and-bass', drumnbass: 'drum-and-bass', hiphop: 'hip-hop' };

function splitTags(genre, tagList) {
  const out = [];
  let g = String(genre ?? '');
  for (const [re, tag] of GENRE_ALIASES) g = g.replace(re, tag);
  for (const part of g.split(/\s*[&/,]\s*|\s+and\s+/i)) out.push(part);
  const raw = String(tagList ?? '');
  for (const m of raw.matchAll(/"([^"]+)"|(\S+)/g)) out.push(m[1] ?? m[2]);
  const seen = new Set();
  for (const t of out) {
    let tag = t.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_-]/gu, '').replace(/^-+|-+$/g, '').slice(0, 32);
    tag = TAG_ALIASES[tag] ?? tag;
    if (tag && !/^\d+$/.test(tag) && tag.length > 1) seen.add(tag);
    if (seen.size >= 6) break;
  }
  return [...seen];
}

const art = (url) => typeof url === 'string' && /^https:\/\/[\w.-]+\.sndcdn\.com\//.test(url) ? url.replace(/-(large|t\d+x\d+|crop|original)\./, '-t300x300.') : null;

/** Трек SoundCloud → то, что хранит NEYAMI. null для неполных записей. */
export function normalizeTrack(t) {
  if (!t || t.kind !== 'track' || !Number.isSafeInteger(t.id) || typeof t.title !== 'string') return null;
  const transcodings = t.media?.transcodings ?? [];
  const playable = rankTranscodings(transcodings);
  const full = playable.some((x) => !x.snipped);
  const ms = Number(t.full_duration || t.duration) || 0;
  return {
    sc_id: t.id,
    title: t.title.slice(0, 200),
    artist: String(t.user?.username || t.publisher_metadata?.artist || 'SoundCloud').slice(0, 120),
    sc_user_id: Number.isSafeInteger(t.user?.id) ? t.user.id : null,
    link: typeof t.permalink_url === 'string' ? t.permalink_url.split('?')[0] : null,
    duration: ms > 0 ? ms / 1000 : null,
    tags: splitTags(t.genre, t.tag_list),
    artwork: art(t.artwork_url) || art(t.user?.avatar_url),
    plays: Number(t.playback_count) || 0,
    likes: Number(t.likes_count) || 0,
    created_at: Date.parse(t.created_at) || Date.now(),
    preview: t.policy === 'SNIP' || (playable.length > 0 && !full),
    // только зашифрованные потоки: правообладатель разрешает слушать трек лишь в приложении SoundCloud
    drm: transcodings.length > 0 && !playable.length,
    blocked: t.policy === 'BLOCK' || t.streamable === false,
  };
}

function normalizePlaylist(p) {
  if (!p || !['playlist', 'system-playlist'].includes(p.kind) || !p.id) return null;
  return {
    id: String(p.id), title: String(p.title || 'Плейлист').slice(0, 200),
    artist: String(p.user?.username || '').slice(0, 120),
    count: Number(p.track_count) || (p.tracks?.length ?? 0),
    artwork: art(p.artwork_url) || art(p.tracks?.find((t) => t.artwork_url)?.artwork_url),
    link: typeof p.permalink_url === 'string' ? p.permalink_url : null,
  };
}

function normalizeUser(u) {
  if (!u || u.kind !== 'user' || !Number.isSafeInteger(u.id) || typeof u.permalink !== 'string') return null;
  return {
    id: u.id, slug: u.permalink, name: String(u.username || u.permalink).slice(0, 120), avatar: art(u.avatar_url),
    followers: Number(u.followers_count) || 0, tracks: Number(u.track_count) || 0, likes: Number(u.likes_count) || 0,
  };
}

/** Формат потока по MIME: mp3, aac, opus или null (например, «audio/mpegurl» — адаптивный плейлист). */
function streamKind(x) {
  const mime = (x.format?.mime_type || '').split(';')[0].trim().toLowerCase();
  if (mime === 'audio/mpeg') return 'mp3';
  if (mime === 'audio/mp4' || mime === 'audio/aac') return 'aac';
  if (mime === 'audio/ogg' || mime === 'audio/opus') return 'opus';
  return null;
}

/**
 * Потоки, которые NEYAMI умеет скачать, от лучшего к худшему: MP3 файлом, HLS с MP3, HLS с AAC, HLS с Opus.
 * Внутри формата — качество выше; отрывки Go+ в самом конце. Зашифрованные и адаптивные потоки не берём.
 */
export function rankTranscodings(transcodings = []) {
  const order = { mp3: 1, aac: 2, opus: 3 };
  const quality = { hq: -0.2, sq: -0.1 };
  const rank = (x) => (x.format.protocol === 'progressive' && streamKind(x) === 'mp3' ? 0 : order[streamKind(x)])
    + (quality[x.quality] ?? 0) + (x.snipped ? 10 : 0);
  return transcodings
    .filter((x) => x?.url && ['progressive', 'hls'].includes(x.format?.protocol) && streamKind(x))
    .sort((a, b) => rank(a) - rank(b));
}
export const pickTranscoding = (transcodings) => rankTranscodings(transcodings)[0] ?? null;

export function createScApi({ fetch: doFetch = globalThis.fetch, dataDir = null, clientId: fixedId = null, now = Date.now, idleMs = 20_000 } = {}) {
  const idFile = dataDir ? path.join(dataDir, 'soundcloud-client-id.txt') : null;
  let clientId = fixedId;
  if (!clientId && idFile) {
    try { const saved = fs.readFileSync(idFile, 'utf8').trim(); if (/^\w{32}$/.test(saved)) clientId = saved; } catch { /* first run */ }
  }
  let discovering = null;
  let downloads = 0;
  const waiting = [];

  async function request(url, { signal, timeout = 15000, accept = 'application/json' } = {}) {
    const signals = [timeout && AbortSignal.timeout(timeout), signal].filter(Boolean);
    let res;
    try {
      res = await doFetch(url, { headers: { 'User-Agent': UA, Accept: accept, 'Accept-Language': 'ru,en;q=0.8' },
        signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0], redirect: 'follow' });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new ScError(502, 'Нет связи с SoundCloud. Проверьте интернет.');
    }
    return res;
  }

  async function discover() {
    const res = await request(SITE + '/', { accept: 'text/html' });
    if (!res.ok) throw new ScError(502, 'SoundCloud не открылся (' + res.status + ')');
    const html = await res.text();
    const hydrated = /"hydratable"\s*:\s*"apiClient"\s*,\s*"data"\s*:\s*\{\s*"id"\s*:\s*"(\w{32})"/.exec(html);
    if (hydrated) return hydrated[1];
    const scripts = [...html.matchAll(/<script[^>]+src="(https:\/\/[\w.-]+\.sndcdn\.com\/[^"]+\.js)"/g)].map((m) => m[1]).reverse();
    for (const src of scripts.slice(0, 12)) {
      const js = await request(src, { accept: '*/*' }).then((r) => (r.ok ? r.text() : '')).catch(() => '');
      const m = /client_id\s*[:=]\s*["'](\w{32})["']/.exec(js) || /[?&]client_id=(\w{32})/.exec(js);
      if (m) return m[1];
    }
    throw new ScError(502, 'Не удалось получить ключ SoundCloud. Обновите NEYAMI или попробуйте позже.');
  }
  function refreshId() {
    discovering ??= discover().then((id) => {
      clientId = id;
      if (idFile) try { fs.writeFileSync(idFile, id); } catch { /* read-only data */ }
      return id;
    }).finally(() => { discovering = null; });
    return discovering;
  }

  /** GET к api-v2 c client_id. Принимает путь или next_href из ответа API. */
  async function get(pathOrUrl, params = {}, { signal } = {}) {
    const u = new URL(pathOrUrl, API);
    if (u.origin !== API) throw new ScError(400, 'Неверный адрес SoundCloud');
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    for (let attempt = 0; attempt < 2; attempt++) {
      const id = clientId ?? await refreshId();
      u.searchParams.set('client_id', id);
      const res = await request(u.href, { signal });
      if ((res.status === 401 || res.status === 403) && attempt === 0 && !fixedId) {
        if (clientId === id) clientId = null;
        continue;
      }
      if (res.status === 404) throw new ScError(404, 'На SoundCloud такого нет или запись закрыта');
      if (res.status === 429) throw new ScError(429, 'SoundCloud просит подождать. Попробуйте через минуту.');
      if (!res.ok) throw new ScError(502, 'SoundCloud ответил ошибкой ' + res.status);
      return res.json();
    }
    throw new ScError(502, 'SoundCloud не принял ключ. Попробуйте позже.');
  }

  const page = (data, map) => ({
    items: (data?.collection ?? []).map(map).filter(Boolean),
    next: typeof data?.next_href === 'string' && data.next_href.startsWith(API + '/') ? data.next_href : null,
  });

  async function hydrate(list, signal) {
    const missing = list.filter((t) => t && t.kind === 'track' && !t.title).map((t) => t.id);
    const full = new Map(list.filter((t) => t?.title).map((t) => [t.id, t]));
    for (let i = 0; i < missing.length; i += 50) {
      const batch = await get('/tracks', { ids: missing.slice(i, i + 50).join(',') }, { signal });
      for (const t of Array.isArray(batch) ? batch : batch?.collection ?? []) full.set(t.id, t);
    }
    return list.map((t) => full.get(t?.id)).map(normalizeTrack).filter(Boolean);
  }

  const query = (q) => {
    const text = String(q ?? '').trim();
    if (!text || text.length > 200) throw new ScError(400, 'Введите запрос до 200 символов');
    return text;
  };

  async function resolve(link, { signal } = {}) {
    let url = scUrl(link);
    if (!url) throw new ScError(400, 'Нужна ссылка на трек, плейлист или профиль SoundCloud');
    if (url.startsWith('https://on.soundcloud.com/')) {
      // короткая ссылка из приложения: адрес трека — в перенаправлении
      const res = await request(url, { signal, accept: 'text/html' });
      url = scUrl(res.url);
      if (!url || url.startsWith('https://on.')) throw new ScError(400, 'Короткая ссылка не открылась. Вставьте полный адрес.');
    }
    const data = await get('/resolve', { url }, { signal });
    if (data.kind === 'track') return { kind: 'track', title: data.title, tracks: [normalizeTrack(data)].filter(Boolean) };
    if (data.kind === 'playlist' || data.kind === 'system-playlist') {
      return { kind: 'playlist', title: data.title, tracks: await hydrate(data.tracks ?? [], signal) };
    }
    if (data.kind === 'user') {
      const { items } = page(await get(`/users/${data.id}/tracks`, { limit: 50, linked_partitioning: 1 }, { signal }), normalizeTrack);
      return { kind: 'user', title: data.username, user: { id: data.id, slug: data.permalink, name: data.username }, tracks: items };
    }
    throw new ScError(400, 'Эту ссылку SoundCloud открыть нельзя');
  }

  async function user(slug, { signal } = {}) {
    const data = await get('/resolve', { url: SITE + '/' + profileSlug(slug) }, { signal });
    const found = normalizeUser(data);
    if (!found) throw new ScError(400, 'Это не профиль SoundCloud');
    return found;
  }

  return {
    get configured() { return true; },
    get clientId() { return clientId; },
    refreshId,
    get,
    resolve,
    user,
    async search(q, { offset = 0, limit = 20, signal } = {}) {
      return page(await get('/search/tracks', { q: query(q), limit, offset, linked_partitioning: 1 }, { signal }), normalizeTrack);
    },
    async searchUsers(q, { offset = 0, limit = 20, signal } = {}) {
      return page(await get('/search/users', { q: query(q), limit, offset, linked_partitioning: 1 }, { signal }), normalizeUser);
    },
    async searchPlaylists(q, { offset = 0, limit = 20, signal } = {}) {
      return page(await get('/search/playlists', { q: query(q), limit, offset, linked_partitioning: 1 }, { signal }), normalizePlaylist);
    },
    /** Популярное с этим жанром или тегом. */
    async tagged(tag, { offset = 0, limit = 20, signal } = {}) {
      return page(await get('/search/tracks', { q: '*', 'filter.genre_or_tag': query(tag).replaceAll('-', ' '), sort: 'popular',
        limit, offset, linked_partitioning: 1 }, { signal }), normalizeTrack);
    },
    /** Самые популярные треки артиста. */
    async top(userId, { next, signal } = {}) {
      const data = next ? await get(next, {}, { signal }) : await get(`/users/${userId}/toptracks`, { limit: 20, linked_partitioning: 1 }, { signal });
      return page(data, normalizeTrack);
    },
    async likes(userId, { next, signal } = {}) {
      const data = next ? await get(next, {}, { signal }) : await get(`/users/${userId}/track_likes`, { limit: 50, linked_partitioning: 1 }, { signal });
      return page(data, (x) => {
        const t = normalizeTrack(x.track);
        return t && { ...t, liked_at: Date.parse(x.created_at) || null };
      });
    },
    async tracks(userId, { next, signal } = {}) {
      const data = next ? await get(next, {}, { signal }) : await get(`/users/${userId}/tracks`, { limit: 50, linked_partitioning: 1 }, { signal });
      return page(data, normalizeTrack);
    },
    /** Плейлисты профиля; liked — вместе с теми, что он лайкнул. */
    async playlists(userId, { signal, liked: withLiked = true } = {}) {
      const own = page(await get(`/users/${userId}/playlists`, { limit: 50, linked_partitioning: 1 }, { signal }), normalizePlaylist).items;
      let liked = [];
      if (withLiked) try {
        liked = page(await get(`/users/${userId}/likes`, { limit: 50, linked_partitioning: 1 }, { signal }), (x) => normalizePlaylist(x.playlist)).items;
      } catch (e) { if (e.status !== 404) throw e; }
      const seen = new Set();
      return [...own, ...liked].filter((p) => !seen.has(p.id) && seen.add(p.id));
    },
    async playlist(id, { signal } = {}) {
      if (!/^\d{1,20}$/.test(String(id))) throw new ScError(400, 'Неверный плейлист');
      const data = await get(`/playlists/${id}`, {}, { signal });
      return { ...normalizePlaylist(data), tracks: await hydrate(data.tracks ?? [], signal) };
    },
    async related(scId, { limit = 25, signal } = {}) {
      return page(await get(`/tracks/${scId}/related`, { limit, offset: 0, linked_partitioning: 1 }, { signal }), normalizeTrack).items;
    },

    /** Загружает звук трека. → { data: Buffer, mime, ext, preview } */
    async audio(scId, { signal } = {}) {
      if (downloads >= 3) await new Promise((r) => waiting.push(r));
      downloads++;
      try {
        const track = await get(`/tracks/${scId}`, {}, { signal });
        if (track.policy === 'BLOCK') throw new ScError(451, 'Трек недоступен в вашем регионе');
        const ranked = rankTranscodings(track.media?.transcodings);
        // отрывок берём, только если целого трека нет вовсе: иначе разовый сбой сохранил бы в кеше 30 секунд вместо трека
        const whole = ranked.filter((x) => !x.snipped);
        const streams = whole.length ? whole : ranked;
        if (!streams.length) throw new ScError(422, 'SoundCloud не отдаёт звук этого трека');
        const params = track.track_authorization ? { track_authorization: track.track_authorization } : {};
        const fetchBin = async (href) => {
          const u = new URL(href);
          if (u.protocol !== 'https:' || !mediaHost(u.hostname)) throw new ScError(502, 'Неожиданный адрес звука');
          // Ждём не весь файл, а очередной кусок: длинный микс на медленной сети качается дольше минуты
          const stalled = new AbortController();
          let timer;
          const arm = () => { clearTimeout(timer); timer = setTimeout(() => stalled.abort(), idleMs); };
          arm();
          try {
            const res = await request(u.href, { signal: signal ? AbortSignal.any([signal, stalled.signal]) : stalled.signal, timeout: 0, accept: '*/*' });
            if (!res.ok) throw new ScError(502, 'Звук не загрузился (' + res.status + ')');
            if (/html|json/i.test(res.headers.get('content-type') ?? '')) throw new ScError(502, 'Вместо звука пришла страница');
            const chunks = [];
            let size = 0;
            for await (const chunk of res.body ?? []) {
              arm();
              size += chunk.length;
              if (size > MAX_AUDIO) throw new ScError(413, 'Слишком большой файл');
              chunks.push(chunk);
            }
            return Buffer.concat(chunks);
          } catch (e) {
            if (e instanceof ScError || signal?.aborted) throw e;
            throw new ScError(502, 'Связь с SoundCloud оборвалась. Попробуйте ещё раз.');
          } finally { clearTimeout(timer); }
        };
        // один сбойный кусок из сотен — не повод бросать весь трек
        const fetchPart = (href) => fetchBin(href).catch((e) => { if (e.status !== 502 || signal?.aborted) throw e; return fetchBin(href); });
        const download = async (pick) => {
          const { url } = await get(pick.url, params, { signal });
          if (pick.format.protocol === 'progressive') return { data: await fetchBin(url), type: 'audio/mpeg' };
          const res = await request(url, { signal, accept: '*/*' });
          if (!res.ok) throw new ScError(502, 'Плейлист звука не загрузился (' + res.status + ')');
          const pl = parsePlaylist(await res.text(), url);
          const parts = [];
          let size = 0;
          // по восемь сегментов параллельно: часовой микс — это сотни коротких файлов
          for (let i = 0; i < pl.segments.length; i += 8) {
            const got = await Promise.all(pl.segments.slice(i, i + 8).map((href) => fetchPart(href)));
            for (const g of got) { size += g.length; parts.push(g); }
            if (size > MAX_AUDIO) throw new ScError(413, 'Слишком большой файл');
          }
          // фрагментированный MP4 (AAC, Opus) склеиваем в обычный файл с таблицей сэмплов — так работает перемотка
          if (pl.init) return { data: remuxFragmented(await fetchPart(pl.init), parts), type: 'audio/mp4' };
          const data = Buffer.concat(parts);
          if (data[0] === 0x47 && data[188] === 0x47) throw new ScError(415, 'Формат потока не поддерживается');
          return { data, type: streamKind(pick) === 'mp3' ? 'audio/mpeg' : streamKind(pick) === 'aac' ? 'audio/aac' : 'audio/ogg' };
        };
        // если поток не отдался (SoundCloud иногда отвечает 404 на один из форматов), пробуем следующий
        let data, type, pick, failure;
        for (const candidate of streams) {
          try {
            ({ data, type } = await download(candidate));
            if (/^\s*[<{]/.test(data.toString('latin1', 0, 64))) throw new ScError(502, 'Вместо звука пришла страница');
            pick = candidate;
            break;
          } catch (error) {
            if (signal?.aborted || error.name === 'AbortError' || error.status === 413) throw error;
            failure = error;
          }
        }
        if (!pick) throw failure;
        if (!data?.length) throw new ScError(422, 'Пустой аудиофайл');
        const ext = { 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'ogg' }[type];
        return { data, mime: type, ext, preview: Boolean(pick.snipped) };
      } finally {
        downloads--;
        waiting.shift()?.();
      }
    },
  };
}
