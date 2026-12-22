import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { createScApi } from '../src/scapi.js';
import { fakeSoundCloud, scTrack, CLIENT_ID } from './fake-soundcloud.js';

// Каталог «SoundCloud»: артист 1 — house, артист 2 — lofi; у трека 1 есть похожие 10–13
const tracks = [
  scTrack(1, { title: 'Sunset House', genre: 'House', user: 1, plays: 2e6 }),
  scTrack(2, { title: 'Rainy Lofi', genre: 'Lofi', user: 2, plays: 500 }),
  scTrack(3, { title: 'Deep Night', genre: 'House', user: 1 }),
  ...[10, 11, 12, 13].map((id) => scTrack(id, { title: 'Related ' + id, genre: 'House', user: 3 + id })),
  scTrack(20, { title: 'Snippet', snipped: true, user: 9 }),
  scTrack(30, { title: 'Lofi Start', genre: 'Lofi', user: 30, duration: 200000 }),
  scTrack(40, { title: 'Techno Dawn', genre: 'Techno', user: 40 }),
  scTrack(41, { title: 'Techno Pulse', genre: 'Techno', user: 41 }),
  scTrack(50, { title: 'Blocked Here', user: 50, policy: 'BLOCK' }),
  scTrack(60, { title: 'Label Hit', genre: 'Pop', user: 60, protocol: 'ctr-encrypted-hls', mime: 'audio/mp4; codecs="mp4a.40.2"' }),
];
const fake = fakeSoundCloud({
  tracks,
  related: { 1: [10, 11, 12, 13, 20] },
  likes: { 2: [1, 50, 3] }, // недоступный в стране трек среди лайков пропускается
  playlists: [{ id: 77, title: 'Вечер', user: 1, tracks: [1, 2, 3] }],
});

let server, base, dir;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neyami-sc-'));
  // кеш на 25 байт: третий трек вытеснит первый
  server = createApp({ dataDir: dir, scApi: createScApi({ fetch: fake.fetch, clientId: CLIENT_ID }), downloader: null, cacheMb: 25 / 1024 / 1024 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function client() {
  let cookie = '';
  return async (p, { method = 'GET', json, headers = {} } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { origin: base, ...(cookie && { cookie }), ...(json && { 'content-type': 'application/json' }), ...headers },
      body: json ? JSON.stringify(json) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const ct = res.headers.get('content-type') ?? '';
    return { status: res.status, headers: res.headers, data: ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
}
const mediaRequests = () => fake.log.filter((u) => u.startsWith('https://cf-media.sndcdn.com/')).length;

test('на своём компьютере — профиль без регистрации; без Origin не пускает', async () => {
  const me = client();
  const info = await me('/api/me');
  assert.equal(info.data.local, true);
  assert.equal(info.data.user, null);
  const bad = await fetch(base + '/api/local-session', { method: 'POST', headers: { origin: 'https://evil.example' } });
  assert.equal(bad.status, 403);
  const first = await me('/api/local-session', { method: 'POST' });
  assert.equal(first.status, 200);
  const again = await client()('/api/local-session', { method: 'POST' });
  assert.equal(again.data.user.id, first.data.user.id, 'один и тот же локальный профиль');
  // в локальный профиль нельзя войти паролем
  const login = await client()('/api/login', { method: 'POST', json: { username: first.data.user.username, password: '!local' } });
  assert.equal(login.status, 401);
});

test('поиск, звук через сервер, кеш, перемотка и признаки звука', async () => {
  const me = client();
  await me('/api/local-session', { method: 'POST' });
  const found = await me('/api/sc/search?q=house');
  assert.equal(found.status, 200);
  const sunset = found.data.tracks.find((t) => t.title === 'Sunset House');
  assert.equal(sunset.source, 'soundcloud');
  assert.equal(sunset.version, 'sc1');
  assert.equal(sunset.artist.username, 'artist1');
  assert.equal(sunset.link, 'https://soundcloud.com/artist1/track-1');
  assert.equal(sunset.artwork, 'https://i1.sndcdn.com/artworks-1-t300x300.jpg');
  assert.equal((await client()(`/api/tracks/${sunset.id}/stream`)).status, 401, 'звук SoundCloud — только своим');

  const before = mediaRequests();
  const audio = await me(`/api/tracks/${sunset.id}/stream?v=sc1`);
  assert.equal(audio.status, 200);
  assert.equal(audio.data.toString(), 'ID3fake-1');
  assert.equal(audio.headers.get('content-type'), 'audio/mpeg');
  const part = await me(`/api/tracks/${sunset.id}/stream`, { headers: { range: 'bytes=3-6' } });
  assert.equal(part.status, 206);
  assert.equal(part.data.toString(), 'fake');
  assert.equal(mediaRequests(), before + 1, 'второй раз — из кеша на диске');

  assert.equal((await me(`/api/tracks/${sunset.id}/stream?v=old`)).status, 404);
  const feat = { bpm: 124, energy: .7, percussive: .6, brightness: .5, dynamics: .3, waveform: Array(96).fill(.5) };
  const posted = await me(`/api/tracks/${sunset.id}/features`, { method: 'POST', json: { features: feat, duration: 180, peak: 60 } });
  assert.equal(posted.data.features.bpm, 124);
  const second = await me(`/api/tracks/${sunset.id}/features`, { method: 'POST', json: { features: { ...feat, bpm: 90 } } });
  assert.equal(second.data.features.bpm, 124, 'признаки сохраняются один раз');

  // официальный релиз лейбла: только зашифрованный поток — не играем, ведём на SoundCloud
  const hit = (await me('/api/sc/search?q=label%20hit')).data.tracks[0];
  assert.equal(hit.drm, true);
  assert.equal(hit.preview, false);
  assert.equal((await me(`/api/tracks/${hit.id}/stream`)).status, 451);

  // свои загрузки отдельно: поиск SoundCloud не засоряет «Мои треки»
  assert.equal((await me('/api/tracks')).data.tracks.length, 0);
  assert.ok((await me('/api/tracks?tag=house')).data.tracks.length >= 2, 'по тегу видно и SoundCloud');
});

test('кеш ограничен: старые файлы вытесняются и скачиваются снова', async () => {
  const me = client();
  await me('/api/local-session', { method: 'POST' });
  const { data } = await me('/api/sc/search?q=related');
  const ids = data.tracks.map((t) => t.id);
  for (const id of ids.slice(0, 3)) assert.equal((await me(`/api/tracks/${id}/prefetch`, { method: 'POST' })).status, 200);
  const cache = await me('/api/cache');
  assert.ok(cache.data.bytes <= 25, JSON.stringify(cache.data));
  const before = mediaRequests();
  assert.equal((await me(`/api/tracks/${ids[0]}/stream`)).data.toString(), 'ID3fake-10');
  assert.equal(mediaRequests(), before + 1, 'вытесненный трек скачан заново');
});

test('профиль SoundCloud по ссылке: лайки переносятся, волна идёт по похожим', async () => {
  const me = client();
  await me('/api/register', { method: 'POST', json: { username: 'listener', password: 'password1' } });
  assert.equal((await me('/api/sc/profile', { method: 'PUT', json: { profile: 'https://soundcloud.com/nobody-here' } })).status, 404);
  const linked = await me('/api/sc/profile', { method: 'PUT', json: { profile: 'soundcloud.com/artist2' } });
  assert.equal(linked.status, 200, JSON.stringify(linked.data));
  assert.equal(linked.data.profile.slug, 'artist2');
  assert.equal(linked.data.added, 2);
  const likes = await me('/api/likes');
  assert.deepEqual(likes.data.tracks.map((t) => t.title).sort(), ['Deep Night', 'Sunset House']);
  // счётчик лайков решает, показывать ли «Микс из лайков» на главной
  assert.equal((await me('/api/wave/settings')).data.likes, 2);

  // снятый в NEYAMI лайк не возвращается при следующей синхронизации
  const deep = likes.data.tracks.find((t) => t.title === 'Deep Night');
  await me(`/api/tracks/${deep.id}/react`, { method: 'POST', json: { value: 0 } });
  assert.equal((await me('/api/sc/sync', { method: 'POST' })).data.added, 0);

  const wave = await me('/api/wave?count=10');
  assert.equal(wave.status, 200);
  const titles = wave.data.items.map((i) => i.track.title);
  assert.ok(titles.includes('Related 10'), titles.join(', '));
  assert.ok(!titles.includes('Snippet'), '30-секундные отрывки не попадают в волну');
  assert.ok(!titles.includes('Rainy Lofi'), 'случайный результат поиска без прослушивания не в волне');
  const related = wave.data.items.find((i) => i.track.title === 'Related 10');
  assert.ok(related.reasons.includes('Похоже на «Sunset House»'), related.reasons.join(' | '));

  const lib = await me('/api/sc/library/likes');
  assert.equal(lib.data.tracks.length, 2);
  const lists = await me('/api/sc/library/playlists');
  assert.deepEqual(lists.data.playlists, []);
  assert.equal((await me('/api/sc/profile', { method: 'DELETE' })).data.profile, null);
  assert.equal((await me('/api/sc/library/likes')).status, 404);
});

test('ссылки: плейлист с неполными треками, профиль артиста, первый запуск по жанрам', async () => {
  const me = client();
  await me('/api/register', { method: 'POST', json: { username: 'opener', password: 'password1' } });
  const pl = await me('/api/sc/open', { method: 'POST', json: { url: 'https://soundcloud.com/artist1/sets/77' } });
  assert.equal(pl.status, 200, JSON.stringify(pl.data));
  assert.equal(pl.data.kind, 'playlist');
  assert.deepEqual(pl.data.tracks.map((t) => t.title), ['Sunset House', 'Rainy Lofi', 'Deep Night']);
  const user = await me('/api/sc/open', { method: 'POST', json: { url: 'https://soundcloud.com/artist1' } });
  assert.equal(user.data.kind, 'user');
  assert.equal(user.data.tracks.length, 2);
  assert.equal((await me('/api/sc/open', { method: 'POST', json: { url: 'https://example.com/x' } })).status, 400);
  const byId = await me('/api/sc/playlists/77');
  assert.equal(byId.data.playlist.title, 'Вечер');

  const fresh = client();
  await fresh('/api/register', { method: 'POST', json: { username: 'newbie', password: 'password1' } });
  assert.equal((await fresh('/api/sc/start', { method: 'POST', json: { tags: [] } })).status, 400);
  const start = await fresh('/api/sc/start', { method: 'POST', json: { tags: ['lofi'] } });
  assert.equal(start.status, 200);
  const wave = await fresh('/api/wave?count=5');
  const top = wave.data.items[0];
  assert.ok(top.track.tags.includes('lofi'), top.track.title);
  assert.ok(top.reasons[0].includes('#lofi'), top.reasons.join(' | '));
  assert.ok(wave.data.items.some((i) => i.track.title === 'Lofi Start'));

  // мост lofi → techno: техно в каталоге ещё нет — сервер сам добирает его из SoundCloud
  const br = await fresh('/api/wave/bridge?from=lofi&to=techno&length=4');
  assert.equal(br.status, 200, JSON.stringify(br.data));
  const route = br.data.items.map((i) => i.track);
  assert.ok(route[0].tags.includes('lofi'), route.map((t) => t.title).join(', '));
  assert.ok(route.at(-1).tags.includes('techno'), route.map((t) => t.title).join(', '));
});
