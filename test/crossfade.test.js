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

test('DJ: переход заканчивается там, где кончается звук, а следующий трек начинается без тишины', async () => {
  const { planMix, audibleBounds, tempoGap, transitions } = await import('../public/crossfade.js');
  const wave = (from, to) => Array.from({ length: 96 }, (_, i) => (i >= from && i < to ? .8 : .01));
  assert.deepEqual(audibleBounds(wave(0, 96), 192), { start: 0, end: 192 });
  const out = { features: { bpm: 124, energy: .6, waveform: wave(0, 84) } }; // последние 12 точек — тишина
  const inc = { features: { bpm: 125, energy: .65, waveform: wave(3, 96) } }; // 3 точки тишины в начале
  const plan = planMix(out, inc, transitions.auto, 192, 192);
  assert.equal(plan.seconds, 12, 'близкий темп — долгое сведение');
  assert.ok(Math.abs(plan.endAt - (168 + .4)) < 1e-9);
  assert.ok(Math.abs(plan.startAt - (6 - .3)) < 1e-9);
  const far = planMix(out, { features: { bpm: 90, energy: .1, waveform: wave(0, 96) } }, transitions.auto, 192, 192);
  assert.equal(far.seconds, 5, 'разная энергия — коротко');
  assert.equal(planMix({}, {}, transitions.club, 200, 200).seconds, 6);
  assert.equal(planMix({}, {}, transitions.auto, 200, 200).seconds, 6, 'без анализа звука — средняя длина');
  assert.ok(tempoGap(87, 174) < .01, 'вдвое быстрее — тот же темп');
  // точка окончания учитывается при старте перехода
  assert.equal(remainingFade({ duration: 192, currentTime: 160, playbackRate: 1 }, 12, 168.4).toFixed(1), '8.4');
  assert.equal(remainingFade({ duration: 192, currentTime: 150, playbackRate: 1 }, 12, 168.4), 0);
});
