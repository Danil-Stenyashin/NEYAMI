// Личная модель вкуса: L2-регуляризованная логистическая регрессия.
// Признаки: звучание (темп, энергия, ударность, яркость, динамика), популярность на SoundCloud и длина трека.
// Обучается заново на текущих сигналах слушателя, поэтому «забыть трек» сразу убирает и обучающий пример.
const KEYS = ['energy', 'percussive', 'brightness', 'dynamics'];
const SIZE = 8;

function vector(t) {
  const f = t.features;
  const audio = f ? [f.bpm ? Math.log2(f.bpm / 120) : 0, ...KEYS.map((k) => 2 * f[k] - 1)] : [0, 0, 0, 0, 0];
  // 0 прослушиваний → −1, 10 тысяч → 0, 100 миллионов → 1; для своих загрузок популярность неизвестна
  const popularity = Number.isFinite(t.ext_plays) ? Math.min(1, Math.log10(1 + Math.max(0, t.ext_plays)) / 4 - 1) : 0;
  const length = t.duration > 0 ? Math.max(-1.5, Math.min(1.5, Math.log2(t.duration / 210))) : 0;
  return [...audio, f ? 1 : 0, popularity, length];
}
const informative = (t) => Boolean(t && (t.features || Number.isFinite(t.ext_plays)));
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);

export function fitPreference(signal, tracks) {
  const rows = [];
  for (const [id, weight] of signal) {
    const t = tracks.get(id);
    if (!informative(t) || Math.abs(weight) < .4) continue;
    rows.push({ x: vector(t), y: weight > 0 ? 1 : 0, w: Math.min(3, Math.abs(weight)) });
  }
  const mass = [0, 0];
  for (const { y, w } of rows) mass[y] += w;
  if (rows.length < 6 || !mass.every(Boolean)) return null;
  const weights = Array(SIZE).fill(0);
  for (let step = 0; step < 40; step++) {
    const grad = weights.map((v) => .08 * v);
    for (const { x, y, w } of rows) {
      const p = 1 / (1 + Math.exp(-dot(x, weights)));
      const error = (p - y) * w / (2 * mass[y]);
      for (let i = 0; i < grad.length; i++) grad[i] += error * x[i];
    }
    for (let i = 0; i < weights.length; i++) weights[i] -= .6 * grad[i];
  }
  return {
    samples: rows.length,
    /** Принимает трек ({features, ext_plays, duration}) или только признаки звука. */
    predict: (x) => {
      const t = x && 'energy' in x ? { features: x } : x;
      return informative(t) ? Math.tanh(dot(vector(t), weights) / 2) : 0;
    },
  };
}
