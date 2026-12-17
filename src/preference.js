// L2-regularized logistic regression on local acoustic features.
// Train from the current signals so "forget" also removes the training example.
function vector(f) {
  return [f.bpm ? Math.log2(f.bpm / 120) : 0,
    ...['energy', 'percussive', 'brightness', 'dynamics'].map(k => 2 * f[k] - 1)];
}
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
export function fitPreference(signal, tracks) {
  const rows = [];
  for (const [id, weight] of signal) {
    const f = tracks.get(id)?.features;
    if (!f || Math.abs(weight) < .4) continue;
    rows.push({ x: vector(f), y: weight > 0 ? 1 : 0, w: Math.min(3, Math.abs(weight)) });
  }
  const mass = [0, 0];
  for (const { y, w } of rows) mass[y] += w;
  if (rows.length < 6 || !mass.every(Boolean)) return null;
  const weights = Array(5).fill(0);
  for (let step = 0; step < 24; step++) {
    const grad = weights.map(v => .08 * v);
    for (const { x, y, w } of rows) {
      const p = 1 / (1 + Math.exp(-dot(x, weights)));
      const error = (p - y) * w / (2 * mass[y]);
      for (let i = 0; i < grad.length; i++) grad[i] += error * x[i];
    }
    for (let i = 0; i < weights.length; i++) weights[i] -= .6 * grad[i];
  }
  return { samples: rows.length, predict: f => f ? Math.tanh(dot(vector(f), weights) / 2) : 0 };
}
