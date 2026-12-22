import test from 'node:test';
import assert from 'node:assert/strict';
import { BANDS, PRESETS, normalizeGains, isFlat, preampDb, presetOf } from '../public/eq.js';

test('эквалайзер: сохранённые значения приводятся к 5 полосам в пределах ±12 дБ', () => {
  assert.deepEqual(normalizeGains(null), [0, 0, 0, 0, 0]);
  assert.deepEqual(normalizeGains([40, -40, 'x', 2.26]), [12, -12, 0, 2.5, 0]);
  for (const { gains } of Object.values(PRESETS)) assert.equal(gains.length, BANDS.length);
});

test('эквалайзер: готовые настройки узнаются, подъём полос даёт запас громкости', () => {
  assert.equal(presetOf(PRESETS.bass.gains), 'bass');
  assert.equal(presetOf([1, 0, 0, 0, 0]), null);
  assert.ok(isFlat(PRESETS.flat.gains));
  assert.equal(preampDb(PRESETS.flat.gains), -0);
  assert.ok(preampDb(PRESETS.bass.gains) < -4);
  assert.equal(preampDb(PRESETS.soft.gains), -1.6);
});
