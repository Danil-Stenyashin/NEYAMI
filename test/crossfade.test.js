import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rampGains, remainingFade, canControlDeckVolume } from '../public/crossfade.js';
import { extractFeatures } from '../public/audio-features.js';
import { sanitizeFeatures } from '../src/sound.js';

test('громкость плавно передаётся, не выходя за диапазон', () => {
  assert.deepEqual(rampGains(-0.1), { outgoing: 1, incoming: 0 });
  assert.deepEqual(rampGains(0.25), { outgoing: .75, incoming: .25 });
  assert.deepEqual(rampGains(1.1), { outgoing: 0, incoming: 1 });
});
test('переход только у короткого остатка обычного аудио', () => {
  assert.equal(remainingFade({ duration: Infinity, currentTime: 19, playbackRate: 1 }), 0);
  assert.equal(remainingFade({ duration: 30, currentTime: 20, playbackRate: 1 }), 0);
  assert.equal(remainingFade({ duration: 30, currentTime: 28, playbackRate: 1 }), 2);
});
test('огибающая соответствует энергии и проверяется при сохранении', () => {
  const x = Float32Array.from({ length: 8000 }, (_, i) => (i < 4000 ? .02 : .8) * (i % 7 - 3) / 3);
  const f = extractFeatures(x, 8000);
  assert.equal(f.waveform.length, 96);
  assert.ok(f.waveform[10] < f.waveform[90]);
  assert.deepEqual(sanitizeFeatures(f).waveform, f.waveform);
  assert.equal(sanitizeFeatures(f, { includeWaveform: false }).waveform, undefined);
  assert.equal(sanitizeFeatures({ ...f, waveform: ['0.1', ...f.waveform.slice(1)] }).waveform, undefined);
});
