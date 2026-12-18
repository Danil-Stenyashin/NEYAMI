/** Переходы между треками: настоящее наложение двух дорожек, без изменения темпа. */
export const CROSSFADE_SECONDS = 3;

export const transitions = {
  cut: { title: 'Без перехода', seconds: 0 },
  smooth: { title: 'Плавный · 3 с', seconds: 3 },
  club: { title: 'DJ · 6 с', seconds: 6, equalPower: true },
  long: { title: 'DJ · 12 с', seconds: 12, equalPower: true },
  auto: { title: 'Авто-DJ', seconds: 8, equalPower: true, smart: true },
};
export const DEFAULT_TRANSITION = 'auto';

export function rampGains(progress, equalPower = false) {
  const p = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;
  if (equalPower && p > 0 && p < 1) {
    return { outgoing: Math.cos(p * Math.PI / 2), incoming: Math.sin(p * Math.PI / 2) };
  }
  return { outgoing: 1 - p, incoming: p };
}

/** Сколько секунд осталось до точки окончания (конец файла или конец звучания), если пора начинать переход. */
export function remainingFade(media, seconds = CROSSFADE_SECONDS, endAt = null) {
  if (media.paused || media.ended || media.seeking || media.playbackRate !== 1) return 0;
  if (!Number.isFinite(media.duration) || media.duration < 2 || !(seconds > 0)) return 0;
  const end = Number.isFinite(endAt) && endAt > 0 && endAt < media.duration ? endAt : media.duration;
  const left = end - media.currentTime;
  return left >= .45 && left <= Math.min(seconds, media.duration / 2) ? left : 0;
}

// Огибающая трека (96 точек, 0..1) → где реально начинается и заканчивается звук
const LOUD = 0.1;
export function audibleBounds(waveform, duration) {
  if (!Array.isArray(waveform) || waveform.length < 8 || !(duration > 0)) return { start: 0, end: duration || null };
  const step = duration / waveform.length;
  const first = waveform.findIndex((v) => v >= LOUD);
  if (first < 0) return { start: 0, end: duration };
  let last = waveform.length - 1;
  while (last > first && waveform[last] < LOUD) last--;
  return { start: first * step, end: Math.min(duration, (last + 1) * step) };
}

/** Насколько различаются темпы (с учётом «вдвое быстрее»): 0 — одинаково, null — неизвестно. */
export function tempoGap(a, b) {
  if (!a || !b) return null;
  let r = Math.max(a, b) / Math.min(a, b);
  while (r > 1.5) r /= 2;
  return Math.abs(r - 1);
}

/**
 * План перехода для пары треков → { seconds, endAt, startAt }.
 * Все режимы пропускают тишину в конце уходящего и в начале следующего трека.
 * Авто-DJ ещё и подбирает длину: близкий темп — долгое сведение, разная энергия — короткое.
 */
export function planMix(outgoing, incoming, preset, outDuration, inDuration) {
  const outF = outgoing?.features, inF = incoming?.features;
  const tail = audibleBounds(outF?.waveform, outDuration);
  const head = audibleBounds(inF?.waveform, inDuration);
  const endAt = tail.end && outDuration - tail.end > 1.5 ? tail.end + 0.4 : null;
  const startAt = head.start > 1 && head.start < inDuration * 0.25 ? Math.max(0, head.start - 0.3) : 0;
  let seconds = preset.seconds;
  if (preset.smart) {
    const gap = tempoGap(outF?.bpm, inF?.bpm);
    seconds = gap === null ? 6 : gap <= 0.04 ? 12 : gap <= 0.08 ? 8 : 5;
    if (outF && inF && Math.abs(outF.energy - inF.energy) > 0.35) seconds = Math.min(seconds, 5);
  }
  return { seconds, endAt, startAt };
}

/** iOS управляет громкостью на уровне системы, даже если volume есть в JS. */
export function canControlDeckVolume(audio, platform = navigator) {
  const appleMobile = /iPhone|iPad|iPod/.test(platform.userAgent)
    || (platform.platform === 'MacIntel' && platform.maxTouchPoints > 1);
  if (appleMobile) return false;
  try {
    const original = audio.volume;
    audio.volume = .4;
    const ok = audio.volume < .41;
    audio.volume = original;
    return ok;
  } catch { return false; }
}
