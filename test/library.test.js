import test from 'node:test';
import assert from 'node:assert/strict';
import { fitPreference } from '../src/preference.js';
import { scLink } from '../public/cloud.js';
import { partial } from '../public/ranges.js';
import { rampGains, remainingFade } from '../public/crossfade.js';
import { recommend } from '../src/recommender.js';
import { readConfig } from '../src/config.js';

test('SC: ссылки на трек, плейлист, профиль и короткие, без меток отслеживания', () => {
  assert.equal(scLink('https://m.soundcloud.com/a/sets/b?utm_source=abc'), 'https://soundcloud.com/a/sets/b');
  assert.equal(scLink('soundcloud.com/artist'), 'https://soundcloud.com/artist');
  assert.equal(scLink('https://on.soundcloud.com/AbC12'), 'https://on.soundcloud.com/AbC12');
  assert.equal(scLink('https://soundcloud.com/a/b?secret_token=s-XyZ'), 'https://soundcloud.com/a/b?secret_token=s-XyZ');
  for (const url of ['https://soundcloud.com.evil/a/b', 'https://x@soundcloud.com/a/b', 'http://soundcloud.com/a/b',
    'https://soundcloud.com/search/sounds', 'https://soundcloud.com/', 'просто текст', 'https://example.com/a/b']) assert.equal(scLink(url), null, url);
});

test('DJ: constant power, short recording cap and cut', () => {
  for (const p of [0, .1, .5, .99, 1]) {
    const { incoming, outgoing } = rampGains(p, true);
    assert.ok(Math.abs(incoming ** 2 + outgoing ** 2 - 1) < 1e-8);
  }
  const deck = { duration: 10, currentTime: 4, playbackRate: 1 };
  assert.equal(remainingFade(deck, 10), 0);
  deck.currentTime = 6;
  assert.equal(remainingFade(deck, 10), 4);
  assert.equal(remainingFade(deck, 0), 0);
});

test('offline audio: range, seek, suffix, invalid requests', async () => {
  for (const [range, text] of [['0-1', '01'], ['3-', '345'], ['-2', '45'], ['4-10', '45']]) {
    const res = await partial(new Response('012345'), 'bytes=' + range);
    assert.equal(res.status, 206);
    assert.equal(await res.text(), text);
  }
  for (const range of ['-', '-0', '6-', '4-3', '1-2,3-4']) {
    assert.equal((await partial(new Response('012345'), 'bytes=' + range)).status, 416);
  }
});

test('local preference model needs both classes and follows changed feedback', () => {
  const features = energy => ({ energy, bpm: 105, percussive: .5, brightness: .5, dynamics: .5 });
  const tracks = new Map(Array.from({ length: 6 }, (_, id) => [id, { features: features(id / 5) }]));
  const signals = new Map([...tracks.keys()].map(id => [id, 1]));
  assert.equal(fitPreference(signals, tracks), null);
  for (const id of [0,1,2]) signals.set(id, -1);
  assert.ok(fitPreference(signals, tracks).predict(features(.9)) > .3);
  for (const [id, weight] of signals) signals.set(id, -weight);
  assert.ok(fitPreference(signals, tracks).predict(features(.9)) < -.3);
  signals.delete(0);
  assert.equal(fitPreference(signals, tracks), null);
});

test('single-user library can build a wave from own tracks', () => {
  const tracks = [{ id: 1, user_id: 1, title: 'Single', tags: [], created_at: Date.now() }];
  assert.equal(recommend({ userId: 1, tracks, includeOwn: true }).items.length, 1);
});

test('example env contains no private keys and OS values take priority', () => {
  const config = readConfig(new URL('../.env.example', import.meta.url), { PORT: '8899' });
  assert.equal(config.PORT, '8899');
  assert.equal(config.NEYAMI_CACHE_MB, '3072');
  assert.deepEqual(Object.keys(config).filter((key) => /SECRET|TOKEN|PASSWORD|CLIENT/.test(key)), []);
});
