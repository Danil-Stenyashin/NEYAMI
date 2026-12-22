// Свои плейлисты, история, выборка по номерам и страницы SoundCloud: артист, тег, похожие, поиск.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { createScApi } from '../src/scapi.js';
import { fakeSoundCloud, scTrack, CLIENT_ID } from './fake-soundcloud.js';

const tracks = [
  scTrack(1, { title: 'Sunset House', genre: 'House', user: 1, plays: 2e6 }),
  scTrack(2, { title: 'Rainy Lofi', genre: 'Lofi', user: 2, plays: 500 }),
  scTrack(3, { title: 'Deep Night', genre: 'House', user: 1, plays: 9e6 }),
  scTrack(4, { title: 'Label Hit', genre: 'House', user: 1, protocol: 'ctr-encrypted-hls', mime: 'audio/mp4; codecs="mp4a.40.2"' }),
  ...Array.from({ length: 24 }, (_, i) => scTrack(100 + i, { title: 'House ' + i, genre: 'House', user: 5 })),
];
const fake = fakeSoundCloud({ tracks, related: { 1: [3, 2] }, playlists: [{ id: 77, title: 'Вечер', user: 1, tracks: [1, 2, 3] }] });

let server, base, dir;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neyami-pl-'));
  server = createApp({ dataDir: dir, scApi: createScApi({ fetch: fake.fetch, clientId: CLIENT_ID }), downloader: null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function user(name) {
  let cookie = '';
  const call = async (p, { method = 'GET', json } = {}) => {
    const res = await fetch(base + p, { method, headers: { origin: base, ...(cookie && { cookie }), ...(json && { 'content-type': 'application/json' }) },
      body: json ? JSON.stringify(json) : undefined });
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return { status: res.status, data: await res.json() };
  };
  await call('/api/register', { method: 'POST', json: { username: name, password: 'password1' } });
  return call;
}
const idsOf = (r) => r.data.tracks.map((t) => t.id);

test('плейлист: создать, наполнить, переставить, переименовать, удалить; чужой не виден', async () => {
  const me = await user('owner');
  const other = await user('stranger');
  const { data: { tracks: [a, b, c] } } = await me('/api/sc/open', { method: 'POST', json: { url: 'https://soundcloud.com/artist1/sets/77' } });

  assert.equal((await me('/api/playlists', { method: 'POST', json: { title: '   ' } })).status, 400);
  const made = await me('/api/playlists', { method: 'POST', json: { title: '  В  дорогу ', track_ids: [a.id, b.id, a.id] } });
  assert.equal(made.status, 201);
  assert.equal(made.data.playlist.title, 'В дорогу');
  assert.equal(made.data.playlist.count, 2, 'повтор не добавляется');
  const id = made.data.playlist.id;

  assert.deepEqual((await me(`/api/playlists/${id}/tracks`, { method: 'POST', json: { track_ids: [b.id, c.id] } })).data, { added: 1 });
  assert.deepEqual(idsOf(await me('/api/playlists/' + id)), [a.id, b.id, c.id]);
  assert.equal((await me(`/api/playlists/${id}/tracks`, { method: 'POST', json: { track_ids: [999999] } })).status, 404);

  await me(`/api/playlists/${id}/order`, { method: 'PUT', json: { track_ids: [c.id, a.id, 555] } });
  assert.deepEqual(idsOf(await me('/api/playlists/' + id)), [c.id, a.id, b.id], 'неназванные треки остаются в конце');

  const list = (await me('/api/playlists?track=' + a.id)).data.playlists;
  assert.equal(list.length, 1);
  assert.equal(list[0].count, 3);
  assert.equal(list[0].has, true);
  assert.ok(list[0].artwork.includes('artworks-3'), 'обложка первого трека');

  await me(`/api/playlists/${id}/tracks/${a.id}`, { method: 'DELETE' });
  assert.equal((await me('/api/playlists?track=' + a.id)).data.playlists[0].has, false);
  assert.equal((await me('/api/playlists/' + id, { method: 'PATCH', json: { title: 'Ночь' } })).data.playlist.title, 'Ночь');

  for (const [p, method, json] of [['', 'GET'], ['', 'DELETE'], ['', 'PATCH', { title: 'x' }], ['/tracks', 'POST', { track_ids: [a.id] }], ['/order', 'PUT', { track_ids: [] }], [`/tracks/${b.id}`, 'DELETE']]) {
    assert.equal((await other(`/api/playlists/${id}${p}`, { method, json })).status, 404, method + p);
  }
  assert.equal((await other('/api/playlists')).data.playlists.length, 0);
  assert.equal((await me('/api/playlists/' + id, { method: 'DELETE' })).status, 200);
  assert.equal((await me('/api/playlists/' + id)).status, 404);
  assert.equal((await fetch(base + '/api/playlists')).status, 401);
});

test('история: каждый трек один раз, недавние сверху; пробы и приватный режим не попадают', async () => {
  const me = await user('historian');
  const { data: { tracks: [a, b, c] } } = await me('/api/sc/open', { method: 'POST', json: { url: 'https://soundcloud.com/artist1/sets/77' } });
  const event = async (id, type) => { await me('/api/events', { method: 'POST', json: { track_id: id, type } }); await new Promise((r) => setTimeout(r, 3)); };
  await event(a.id, 'play');
  await event(b.id, 'play');
  await event(a.id, 'complete');
  await event(c.id, 'preview_complete');
  assert.deepEqual(idsOf(await me('/api/history')), [a.id, b.id]);
  await me('/api/wave/settings', { method: 'PUT', json: { private_mode: true } });
  await event(c.id, 'play');
  assert.deepEqual(idsOf(await me('/api/history')), [a.id, b.id]);
});

test('треки по номерам приходят в том же порядке, лишнее отбрасывается', async () => {
  const me = await user('resumer');
  const { data: { tracks: [a, b, c] } } = await me('/api/sc/open', { method: 'POST', json: { url: 'https://soundcloud.com/artist1/sets/77' } });
  await me(`/api/tracks/${c.id}/react`, { method: 'POST', json: { value: 1 } });
  const got = await me(`/api/tracks?ids=${c.id},999999,abc,${a.id},${c.id},-1,${b.id}`);
  assert.deepEqual(idsOf(got), [c.id, a.id, b.id]);
  assert.equal(got.data.tracks[0].my_reaction, 1);
});

test('волна: material говорит, есть ли из чего выбирать; пустые значения не сбрасывают настройки', async () => {
  const me = await user('settler');
  const { data: { tracks: [a] } } = await me('/api/sc/open', { method: 'POST', json: { url: 'https://soundcloud.com/artist1/sets/77' } });
  await me(`/api/tracks/${a.id}/react`, { method: 'POST', json: { value: 1 } });
  assert.equal((await me('/api/wave/settings')).data.material, true);
  await me('/api/wave/settings', { method: 'PUT', json: { discovery: 0.9 } });
  assert.equal((await me('/api/wave/settings', { method: 'PUT', json: { discovery: null } })).data.settings.discovery, 0.9);
});

test('SoundCloud: артист, поиск артистов и плейлистов, тег с подгрузкой, похожие', async () => {
  const me = await user('browser');
  const { artist } = (await me('/api/sc/artist/artist1')).data;
  assert.equal(artist.name, 'artist1');
  const top = (await me(`/api/sc/artist/${artist.id}/top`)).data;
  assert.deepEqual(top.tracks.map((t) => t.title), ['Deep Night', 'Sunset House', 'Label Hit']);
  assert.equal((await me(`/api/sc/artist/${artist.id}/tracks`)).data.tracks.length, 3);
  assert.equal((await me(`/api/sc/artist/${artist.id}/playlists`)).data.playlists[0].title, 'Вечер');
  assert.equal((await me(`/api/sc/artist/${artist.id}/secrets`)).status, 404);
  assert.equal((await me('/api/sc/artist/nobody-here')).status, 404);
  assert.equal((await me('/api/sc/artist/%E0%A4%A')).status, 400);

  assert.deepEqual((await me('/api/sc/search?q=artist2&kind=users')).data.users.map((u) => u.slug), ['artist2']);
  assert.equal((await me('/api/sc/search?q=' + encodeURIComponent('вечер') + '&kind=playlists')).data.playlists[0].count, 3);
  assert.equal((await me('/api/sc/search?q=x&kind=films')).status, 400);

  const first = (await me('/api/sc/tag/house')).data;
  assert.equal(first.tracks.length, 20);
  assert.equal(first.tracks[0].title, 'Deep Night');
  assert.equal(first.next, 20);
  const rest = (await me('/api/sc/tag/house?offset=20')).data;
  assert.equal(rest.next, null);
  assert.equal(new Set([...first.tracks, ...rest.tracks].map((t) => t.id)).size, 27);

  const similar = (await me(`/api/tracks/${top.tracks[1].id}/similar`)).data;
  assert.equal(similar.track.title, 'Sunset House');
  assert.deepEqual(similar.tracks.map((t) => t.title), ['Deep Night', 'Rainy Lofi']);
});
