// Найденное при проверке 0.7.0: утечка файлов, вход, чужие данные, сбои SoundCloud.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { createScApi } from '../src/scapi.js';
import { fakeSoundCloud, scTrack, CLIENT_ID } from './fake-soundcloud.js';

const tracks = [scTrack(1, { user: 1 }), scTrack(2, { user: 2 }), scTrack(3, { user: 3 })];
tracks[2].media.transcodings.push({ ...tracks[2].media.transcodings[0], url: 'https://api-v2.soundcloud.com/media/soundcloud:tracks:3/x/stream/progressive?snip', snipped: true });
const fake = fakeSoundCloud({ tracks, likes: { 1: [2], 2: [3] } });
let media = null; // подмена ответа CDN
let holdLikes = null; // задержка лайков профиля 1
const scFetch = async (input, init) => {
  const u = new URL(typeof input === 'string' ? input : input.url);
  if (media && u.hostname === 'cf-media.sndcdn.com') return media(u, init);
  if (holdLikes && u.pathname === '/users/1/track_likes') await holdLikes;
  return fake.fetch(input, init);
};

let server, base, dir;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neyami-hard-'));
  server = createApp({ dataDir: dir, downloader: null, scApi: createScApi({ fetch: scFetch, clientId: CLIENT_ID, idleMs: 150 }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function user(name) {
  const res = await fetch(base + '/api/register', { method: 'POST', body: JSON.stringify({ username: name, password: 'password1' }) });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  return async (p, { method = 'GET', json, body, headers = {} } = {}) => {
    const r = await fetch(base + p, { method, headers: { cookie, ...headers }, body: json === undefined ? body : JSON.stringify(json) });
    const data = r.headers.get('content-type')?.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer());
    return { status: r.status, data };
  };
}

test('оборванная перемотка не оставляет файл открытым; чужое без входа не видно', async (t) => {
  const me = await user('owner');
  const other = await user('other');
  const { track } = (await me('/api/tracks?title=Big', { method: 'POST', body: Buffer.alloc(20_000_000, 1), headers: { 'content-type': 'audio/mpeg' } })).data;
  for (const p of ['/api/tracks', `/api/tracks/${track.id}`, `/api/tracks/${track.id}/stream`, '/api/tags', '/api/legacy', '/api/users/owner']) {
    assert.equal((await fetch(base + p)).status, 401, p);
  }
  assert.equal((await me('/api/users/~soundcloud')).status, 404);
  const feat = { bpm: 120, energy: 0.5, brightness: 0.5, percussive: 0.5, dynamics: 0.5 };
  assert.equal((await other(`/api/tracks/${track.id}/features`, { method: 'POST', json: { features: feat, duration: 1 } })).status, 403);

  const opened = [];
  const original = fs.createReadStream;
  fs.createReadStream = (...args) => { const s = original(...args); opened.push(s); return s; };
  t.after(() => { fs.createReadStream = original; });
  const login = await fetch(base + '/api/login', { method: 'POST', body: JSON.stringify({ username: 'owner', password: 'password1' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => {
      http.get(`${base}/api/tracks/${track.id}/stream`, { headers: { cookie, range: 'bytes=0-' } }, (res) => {
        res.once('data', () => { res.destroy(); resolve(); });
      });
    });
  }
  for (let i = 0; i < 100 && !opened.every((s) => s.closed); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(opened.length, 10);
  assert.ok(opened.every((s) => s.closed), 'все файлы закрыты');
});

test('подбор пароля ограничен, в том числе параллельными запросами', async () => {
  await user('victim');
  const login = (password, name = 'victim') => fetch(base + '/api/login', { method: 'POST', body: JSON.stringify({ username: name, password }) }).then((r) => r.status);
  const got = await Promise.all(Array.from({ length: 15 }, () => login('wrong-password')));
  assert.equal(got.filter((s) => s === 401).length, 10);
  assert.equal(got.filter((s) => s === 429).length, 5);
  assert.equal(await login('password1'), 429);
  assert.equal(await login('password1', 'owner'), 200, 'другим вход не закрыт');
});

test('кривые запросы получают понятный ответ', async () => {
  const me = await user('curious');
  assert.equal((await me('/api/events', { method: 'POST', json: null })).status, 400);
  assert.equal((await me('/api/tracks?limit=1.5')).status, 200);
  assert.equal((await me('/api/events', { method: 'POST', body: 'x'.repeat(200_000) })).status, 413);
});

test('регистрацию можно закрыть', async () => {
  const closedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neyami-closed-'));
  const closed = createApp({ dataDir: closedDir, downloader: null, registration: false });
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const res = await fetch(`http://127.0.0.1:${closed.address().port}/api/register`, { method: 'POST', body: JSON.stringify({ username: 'guest', password: 'password1' }) });
  assert.equal(res.status, 403);
  closed.closeAllConnections();
  await new Promise((r) => closed.close(r));
  fs.rmSync(closedDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('страница вместо звука, отрывок вместо трека и зависшая загрузка не попадают в кеш', async (t) => {
  t.after(() => { media = null; });
  const me = await user('listener');
  const open = async (id) => (await me('/api/sc/open', { method: 'POST', json: { url: tracks[id - 1].permalink_url } })).data.tracks[0].id;
  const first = await open(1);
  media = () => new Response('<html>Access denied</html>', { headers: { 'content-type': 'audio/mpeg' } });
  assert.equal((await me(`/api/tracks/${first}/stream`)).status, 502);
  media = (_u, { signal }) => new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from('ID3')); signal.addEventListener('abort', () => c.error(signal.reason)); } })); // начал и замолчал
  assert.equal((await me(`/api/tracks/${first}/stream`)).status, 502);
  media = null;
  assert.equal((await me(`/api/tracks/${first}/stream`)).data.toString(), 'ID3fake-1');

  const both = await open(3);
  media = () => new Response('', { status: 503 });
  assert.equal((await me(`/api/tracks/${both}/stream`)).status, 502);
  media = null;
  assert.equal((await me(`/api/tracks/${both}/stream`)).status, 200);
  assert.equal((await me(`/api/tracks/${both}`)).data.track.preview, false);
});

test('сменили профиль SoundCloud во время загрузки лайков — переносятся лайки нового', async (t) => {
  t.after(() => { holdLikes = null; });
  const me = await user('switcher');
  let release;
  holdLikes = new Promise((r) => { release = r; });
  const slow = me('/api/sc/profile', { method: 'PUT', json: { profile: 'artist1' } });
  while (!(await me('/api/sc/profile')).data.profile) await new Promise((r) => setTimeout(r, 10));
  const fast = await me('/api/sc/profile', { method: 'PUT', json: { profile: 'artist2' } });
  assert.equal(fast.data.added, 1);
  release();
  await slow;
  const likes = (await me('/api/likes')).data.tracks;
  assert.deepEqual(likes.map((x) => x.title), ['Track 3']);
});
