import { test } from 'node:test';
import assert from 'node:assert/strict';
import { packSession, parseSession, sessionIds, fillSession } from '../public/session.js';

const track = (id, extra = {}) => ({ id, title: 'T' + id, ...extra });
const item = (id, extra = {}) => ({ track: track(id), reasons: ['Из ваших лайков'], ...extra });

test('сессия: трек, позиция, очередь и история переживают перезапуск', () => {
  const text = packSession({ user: 7, mode: 'wave', current: item(1), position: 63.4567, queue: [item(2, { manual: true }), item(3)], history: [item(9)] });
  assert.ok(!text.includes('T1'), 'сами треки не хранятся');
  const s = parseSession(text, 7);
  assert.deepEqual(sessionIds(s), [1, 2, 3, 9]);
  const back = fillSession(s, [track(1), track(2), track(3), track(9)]);
  assert.equal(back.current.track.title, 'T1');
  assert.equal(back.position, 63.5);
  assert.deepEqual(back.queue.map((i) => [i.track.id, Boolean(i.manual)]), [[2, true], [3, false]]);
  assert.deepEqual(back.history.map((i) => i.track.id), [9]);
});

test('чужая, испорченная и пустая сессия не восстанавливается', () => {
  const text = packSession({ user: 7, mode: 'list', current: item(1) });
  assert.equal(parseSession(text, 8), null);
  for (const bad of [null, '', '{', 'null', '{"user":7}', '{"user":7,"mode":"preview","current":{"id":1}}', '{"user":7,"mode":"wave","current":{"id":"1"}}']) assert.equal(parseSession(bad, 7), null, String(bad));
  assert.equal(packSession({ user: 7, mode: 'preview', current: item(1) }), null, 'пробы не запоминаются');
  assert.equal(packSession({ user: 7, mode: 'wave', current: null }), null);
});

test('исчезнувшие и закрытые треки пропускаются, переход без концов становится списком', () => {
  const s = parseSession(packSession({ user: 1, mode: 'bridge', bridge: null, current: item(1), queue: [item(2), item(3), item(4)] }), 1);
  assert.equal(s.mode, 'list');
  const back = fillSession(s, [track(1), track(3, { drm: true }), track(4)]);
  assert.deepEqual(back.queue.map((i) => i.track.id), [4]);
  assert.equal(fillSession(s, [track(4)]).current, null);
});

test('длинная очередь обрезается', () => {
  const s = parseSession(packSession({ user: 1, mode: 'list', current: item(1), queue: Array.from({ length: 400 }, (_, i) => item(i + 2)), history: Array.from({ length: 90 }, (_, i) => item(1000 + i)) }), 1);
  assert.equal(s.queue.length, 100);
  assert.equal(s.history.length, 30);
  assert.equal(s.history.at(-1), 1089);
});
