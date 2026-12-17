import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { CALLBACK, createSoundCloud } from '../src/soundcloud.js';
import { DESKTOP_SC, desktopProof } from '../src/soundcloud-desktop.js';
import { desktopSoundCloud, sanitizeBroker } from '../desktop/soundcloud-controller.mjs';

const random = () => crypto.randomBytes(32).toString('base64url');
async function freePort() {
  const temp = net.createServer();
  await new Promise((r) => temp.listen(0, '127.0.0.1', r));
  const port = temp.address().port;
  await new Promise((r) => temp.close(r));
  return port;
}

async function broker(t) {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let exchanged = 0, revoked = 0, codeChallenge = '';
  const token = 'fixture-oauth-only', refresh = 'fixture-refresh-only';
  const soundCloud = createSoundCloud({ id: 'TEST_ONLY', secret: 'mock-confidential-secret', redirect: base + CALLBACK }, {
    fetcher: async (target, options) => {
      const u = new URL(target);
      if (u.origin === 'https://secure.soundcloud.com' && u.pathname === '/oauth/token') {
        exchanged++;
        const { body } = options;
        assert.equal(body.get('client_secret'), 'mock-confidential-secret');
        assert.equal(body.get('code'), 'FAKECODE');
        assert.equal(desktopProof(body.get('code_verifier')), codeChallenge);
        return Response.json({ access_token: token, refresh_token: refresh, expires_in: 3600 });
      }
      assert.equal(u.origin, 'https://api.soundcloud.com');
      assert.equal(options.headers.Authorization, 'OAuth ' + token);
      if (u.pathname === '/disconnect') { revoked++; return new Response(null, { status: 204 }); }
      if (u.pathname === '/me/likes/tracks') return Response.json({ collection: [{ title: 'Тестовый трек', user: { username: 'test' },
        permalink_url: 'https://soundcloud.com/test/track', url: 'https://example.invalid/ignore' }] });
      return Response.json({ collection: [] });
    },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neyami-sc-pair-'));
  const server = createApp({ dataDir: dir, soundCloud, desktopBrokerEnabled: true });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  t.after(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); fs.rmSync(dir, { recursive: true, force: true }); });
  const native = async (op, data, cap, origin = base) => {
    const opts = { method: 'POST', redirect: 'manual', headers: { Origin: origin, 'Content-Type': 'application/json',
      ...(cap ? { Authorization: 'Neyami-Desktop ' + cap } : {}) }, body: JSON.stringify(data) };
    const res = await fetch(base + DESKTOP_SC + op, opts);
    return { status: res.status, data: await res.json(), cache: res.headers.get('cache-control') };
  };
  const page = async (target, cookie, fields, origin = base) => {
    const opts = { redirect: 'manual', headers: { ...(cookie ? { Cookie: cookie } : {}),
      ...(fields ? { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      ...(fields ? { method: 'POST', body: new URLSearchParams(fields) } : {}) };
    const res = await fetch(target.startsWith(base) ? target : base + target, opts);
    return { status: res.status, content: await res.text(), loc: res.headers.get('location'),
      cookie: res.headers.get('set-cookie')?.split(';')[0], csp: res.headers.get('content-security-policy') };
  };
  async function approve(url, pairing) {
    const first = await page(url);
    assert.equal(first.status, 200);
    assert.ok(!first.content.includes(pairing));
    assert.match(first.csp, /frame-ancestors 'none'/);
    const flow = new URL(url).searchParams.get('flow');
    const form = { flow, pairing };
    const bad = await page(DESKTOP_SC + 'consent', first.cookie, { ...form, pairing: 'not-the-code' });
    assert.equal(bad.status, 403);
    assert.equal((await page(DESKTOP_SC + 'consent', undefined, form)).status, 403);
    const accepted = await page(DESKTOP_SC + 'consent', first.cookie, form);
    assert.equal(accepted.status, 200);
    const href = accepted.content.match(/href="(https:\/\/secure\.soundcloud\.com\/authorize\?[^\"]+)"/)?.[1];
    const auth = new URL(href.replaceAll('&amp;', '&'));
    assert.equal(auth.origin, 'https://secure.soundcloud.com');
    assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(!auth.href.includes(pairing));
    codeChallenge = auth.searchParams.get('code_challenge');
    const cb = CALLBACK + '?' + new URLSearchParams({ state: auth.searchParams.get('state'), code: 'FAKECODE' });
    assert.equal((await page(cb)).status, 403);
    const complete = await page(cb, first.cookie);
    assert.equal(complete.status, 303);
    assert.equal(complete.loc, DESKTOP_SC + 'done?result=ok');
    assert.ok(!complete.loc.includes('FAKECODE'));
    return cb;
  }
  return { base, native, page, approve, counts: () => ({ exchanged, revoked }) };
}

test('брокер использует только допустимый HTTPS origin или явно включённый IPv4 loopback', () => {
  assert.equal(sanitizeBroker('https://neyami.example'), 'https://neyami.example');
  assert.equal(sanitizeBroker('https://neyami.example/redirect'), null);
  assert.equal(sanitizeBroker('https://a@neyami.example'), null);
  assert.equal(sanitizeBroker('http://127.0.0.1:39122'), null);
  assert.equal(sanitizeBroker('http://localhost:39122', true), null);
  assert.equal(sanitizeBroker('http://127.0.0.1:39122', true), 'http://127.0.0.1:39122');
});

test('broker: явное согласие, привязка к браузеру и устройству, одноразовая выдача и отдельный отзыв', async (t) => {
  const b = await broker(t), proof = random();
  assert.equal((await b.native('start', { challenge: desktopProof(proof) }, null, 'https://other.invalid')).status, 403);
  const started = await b.native('start', { challenge: desktopProof(proof) });
  assert.equal(started.status, 200);
  assert.match(started.cache, /no-store/);
  const data = { flow: started.data.flow, proof };
  assert.equal((await b.native('poll', { ...data, proof: random() })).status, 410);
  assert.equal((await b.native('poll', data)).data.status, 'pending');
  const cb = await b.approve(b.base + DESKTOP_SC + 'approve?flow=' + data.flow, started.data.pairing);
  assert.equal(b.counts().exchanged, 1);
  assert.equal((await b.page(cb)).status, 403);
  const [picked, replay] = await Promise.all([b.native('poll', data), b.native('poll', data)]);
  const won = picked.status === 200 ? picked : replay;
  assert.equal(won.data.status, 'connected');
  assert.equal((picked.status === 200 ? replay : picked).status, 410);
  const cap = won.data.capability;
  assert.ok(cap && !cap.includes('fixture-oauth'));
  assert.equal((await b.native('items', { proof: random(), key: 'likes' }, cap)).status, 410);
  assert.equal((await b.native('items', { proof, key: 'likes' }, random())).status, 410);
  assert.equal((await b.native('items', { proof, key: 'likes' })).status, 410);
  const list = await b.native('items', { proof, key: 'likes' }, cap);
  assert.deepEqual(list.data, { items: [{ title: 'Тестовый трек', artist: 'test', link: 'https://soundcloud.com/test/track' }], next: null });
  assert.deepEqual((await b.native('disconnect', { proof }, cap)).data, { revoked: true });
  assert.equal(b.counts().revoked, 1);
  assert.equal((await b.native('items', { proof, key: 'likes' }, cap)).status, 410);
});

test('desktop main controller: не открывает произвольный URL, возвращается только той же локальной сессии', async (t) => {
  const b = await broker(t);
  let current = { id: 8, sid: 'originating-local-session' }, opened, focus = 0;
  const c = desktopSoundCloud({ brokerOrigin: b.base, allowDev: true, getPrincipal: async () => current,
    openBrowser: async (url) => { opened = url; }, onLinked: () => focus++ });
  t.after(() => c.close());
  assert.equal((await c.open()).ok, false);
  const first = await c.begin();
  assert.ok(first.ok && first.pairing);
  assert.equal(opened, undefined);
  assert.equal((await c.open('https://unexpected.invalid')).ok, true);
  assert.equal(new URL(opened).origin, b.base);
  const oldURL = opened;
  current = { id: 8, sid: 'new-local-session-same-account' };
  const changed = await c.status();
  assert.equal(changed.pending, undefined);
  assert.equal(changed.connected, false);
  const gone = await b.page(oldURL);
  assert.equal(gone.status, 410);
  assert.equal(focus, 0);
  const next = await c.begin();
  await c.open();
  await b.approve(opened, next.pairing);
  await c.tick();
  assert.equal(focus, 1);
  assert.deepEqual(await c.status(), { configured: true, connected: true });
  assert.deepEqual(await c.items('likes', null),
    { ok: true, items: [{ title: 'Тестовый трек', artist: 'test', link: 'https://soundcloud.com/test/track' }], next: null });
  current = { id: 99, sid: 'other-user-session' };
  assert.deepEqual(await c.status(), { configured: true, connected: false });
  assert.equal((await c.items('likes')).ok, false);
  assert.equal(b.counts().revoked, 0); // logout forgets only its local capability
});
