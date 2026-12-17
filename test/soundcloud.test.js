import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { CALLBACK, createSoundCloud } from '../src/soundcloud.js';

const origin = 'http://127.0.0.1:31337';
const host = new URL(origin).host;
const redirect = origin + CALLBACK;

function params(url) { return new URL(url).searchParams; }
function json(data) { return Response.json(data); }
function track(title, link = 'https://soundcloud.com/author/demo') {
  return { title, user: { username: 'fixture artist', email: 'not-for-browser' }, permalink_url: link, stream_url: 'not-for-browser' };
}
async function fixture(t, fetcher, { configured = true, now } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neyami-sc-'));
  const server = createApp({ dataDir: dir, soundCloud: createSoundCloud(configured ? { id: 'fixt-id', secret: 'fixt-only-secret', redirect } : {}, { fetcher, now }) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const session = () => {
    let sid;
    return (p, { method = 'GET', body, from, servedFor = host } = {}) => new Promise((resolve, reject) => {
      const request = http.request({
        hostname: '127.0.0.1', port: server.address().port, path: p, method,
        headers: { Host: servedFor, ...(sid && { Cookie: sid }), ...(from && { Origin: from }),
          ...(body && { 'Content-Type': 'application/json' }) },
      }, (res) => {
        if (res.headers['set-cookie']) sid = res.headers['set-cookie'][0].split(';')[0];
        let raw = '';
        res.on('data', (c) => { raw += c.toString('utf8'); });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data: raw ? JSON.parse(raw) : {} }));
      });
      request.once('error', reject);
      request.end(body ? JSON.stringify(body) : undefined);
    });
  };
  return session;
}
const post = (body) => ({ method: 'POST', from: origin, body });
async function register(client, name) {
  assert.equal((await client('/api/register', post({ username: name, password: 'synthetic123' }))).status, 200);
}
const p = '/api/soundcloud/';
async function start(client) {
  const answer = await client(p + 'connect', post());
  assert.equal(answer.status, 200);
  assert.match(answer.headers['cache-control'], /no-store/);
  const u = new URL(answer.data.url);
  assert.equal(u.origin, 'https://secure.soundcloud.com');
  assert.equal(u.pathname, '/authorize');
  assert.equal(u.searchParams.get('redirect_uri'), redirect);
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.ok(!answer.data.url.includes('fixt-only-secret'));
  return u.searchParams;
}
const cb = (query, code = 'fixture-authz-code') => CALLBACK + '?' + new URLSearchParams({ state: query.get('state'), code });
const token = (suffix, lifetime = 3600) => json({ access_token: 'fixture-a-' + suffix, refresh_token: 'fixture-r-' + suffix, expires_in: lifetime });

test('SoundCloud выключен без ключей, NEYAMI продолжает работать', async (t) => {
  const make = await fixture(t, () => assert.fail('Unexpected request'), { configured: false });
  const u = make();
  assert.equal((await u(p + 'status')).status, 401);
  await register(u, 'test_disabled');
  assert.deepEqual((await u(p + 'status')).data, { configured: false, available: false, connected: false });
  assert.equal((await u(p + 'connect', post())).status, 503);
  assert.equal((await u('/api/wave/mix')).status, 200);
});

test('SoundCloud: PKCE, origin, связка с сессией, запрет повтора, приватные списки, страницы и отзыв', async (t) => {
  let oauthExchanges = 0, revoked = 0, challenge;
  const make = await fixture(t, async (input, opt) => {
    const u = new URL(input);
    assert.equal(opt.redirect, 'error');
    if (u.origin === 'https://secure.soundcloud.com') {
      oauthExchanges++;
      assert.equal(u.pathname, '/oauth/token');
      assert.equal(opt.body.get('grant_type'), 'authorization_code');
      assert.equal(opt.body.get('client_secret'), 'fixt-only-secret');
      assert.equal(opt.body.get('redirect_uri'), redirect);
      assert.equal(opt.body.get('code'), 'fixture-authz-code');
      assert.equal(crypto.createHash('sha256').update(opt.body.get('code_verifier')).digest('base64url'), challenge);
      return token('primary');
    }
    assert.equal(u.origin, 'https://api.soundcloud.com');
    assert.equal(opt.headers.Authorization, 'OAuth fixture-a-primary');
    switch (u.pathname) {
      case '/me/likes/tracks':
        if (u.searchParams.get('cursor')) return json({ collection: [track('Page 2', 'https://unexpected.invalid/exfil')],
          next_href: 'https://unexpected.invalid/not-accepted' });
        return json({
          collection: [track('Page 1'), track('Private-like title', 'https://soundcloud.com/author/demo/s-private')],
          next_href: 'https://api.soundcloud.com/me/likes/tracks?cursor=abc',
        });
      case '/me/playlists':
        assert.equal(u.searchParams.get('show_tracks'), 'false');
        return json({ collection: [track('My list', 'https://soundcloud.com/author/sets/demo')] });
      case '/me/likes/playlists':
        return json({ collection: [track('Saved list', 'https://soundcloud.com/author/sets/liked')] });
      case '/disconnect':
        assert.equal(opt.method, 'POST');
        revoked++;
        return new Response(null, { status: 204 });
      default: assert.fail(u.pathname);
    }
  });
  const one = make(), two = make();
  await register(one, 'test_first'); await register(two, 'test_second');
  assert.equal((await one(p + 'connect', { method: 'POST', from: 'https://different-origin.invalid' })).status, 403);
  assert.equal((await one(p + 'connect', { ...post(), servedFor: 'different-origin.invalid' })).status, 503);
  const q = await start(one); challenge = q.get('code_challenge');
  const forged = new URLSearchParams(q); forged.set('state', 'f'.repeat(43));
  assert.match((await one(cb(forged))).headers.location, /expired$/);
  assert.match((await two(cb(q))).headers.location, /expired$/);
  assert.equal(oauthExchanges, 0);
  const accepted = await one(cb(q));
  assert.equal(accepted.status, 303);
  assert.equal(accepted.headers['referrer-policy'], 'no-referrer');
  assert.match(accepted.headers.location, /connected$/);
  assert.match((await one(cb(q))).headers.location, /expired$/);
  assert.equal(oauthExchanges, 1);
  assert.equal((await one(p + 'status')).data.connected, true);
  assert.equal((await two(p + 'status')).data.connected, false);
  assert.equal((await two(p + 'items/likes')).status, 401);
  assert.equal((await one(p + 'items/toString')).status, 400);
  const page = await one(p + 'items/likes');
  assert.match(page.headers['cache-control'], /no-store/);
  assert.deepEqual(page.data.items, [
    { title: 'Page 1', artist: 'fixture artist', link: 'https://soundcloud.com/author/demo' },
    { title: 'Private-like title', artist: 'fixture artist', link: null },
  ]);
  assert.match(page.data.next, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await one(p + 'items/playlists?cursor=' + page.data.next)).status, 400);
  const page2 = await one(p + 'items/likes?cursor=' + page.data.next);
  assert.equal(page2.data.items[0].title, 'Page 2');
  assert.equal(page2.data.items[0].link, null);
  assert.equal(page2.data.next, null);
  assert.equal((await one(p + 'items/likes?cursor=' + page.data.next)).status, 400);
  assert.equal((await one(p + 'items/playlists')).data.items[0].title, 'My list');
  assert.equal((await one(p + 'items/likedPlaylists')).data.items[0].title, 'Saved list');
  assert.equal((await one(p + 'disconnect', { method: 'POST' })).status, 403);
  assert.deepEqual((await one(p + 'disconnect', post())).data, { revoked: true });
  assert.equal(revoked, 1);
  assert.equal((await one(p + 'items/likes')).status, 401);
  const newFlow = await start(one); challenge = newFlow.get('code_challenge');
  await one('/api/logout', post());
  assert.match((await one(cb(newFlow))).headers.location, /expired$/);
  assert.equal(oauthExchanges, 1);
});

test('параллельная автоподгрузка обновляет одноразовый токен ровно один раз', async (t) => {
  let now = 100_000, renewal = 0;
  const make = await fixture(t, async (input, opt) => {
    const u = new URL(input);
    if (u.pathname === '/oauth/token') {
      if (opt.body.get('grant_type') === 'authorization_code') return token('old', 60);
      assert.equal(opt.body.get('refresh_token'), 'fixture-r-old');
      renewal++;
      await new Promise((r) => setTimeout(r, 30));
      return token('new');
    }
    assert.equal(opt.headers.Authorization, 'OAuth fixture-a-new');
    return json({ collection: [] });
  }, { now: () => now });
  const user = make();
  await register(user, 'test_refresh');
  const q = await start(user);
  assert.match((await user(cb(q))).headers.location, /connected$/);
  now += 45_000;
  const pages = await Promise.all(['likes', 'playlists', 'likedPlaylists'].map((list) => user(p + 'items/' + list)));
  assert.deepEqual(pages.map((x) => x.status), [200, 200, 200]);
  assert.equal(renewal, 1);
  now += 13 * 3600_000;
  assert.equal((await user(p + 'status')).data.connected, false);
  const old = await start(user);
  now += 11 * 60_000;
  assert.match((await user(cb(old))).headers.location, /expired$/);
});
