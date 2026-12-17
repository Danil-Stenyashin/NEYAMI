/** A short real overlap of two media elements, no tempo change. */
export const CROSSFADE_SECONDS = 3;

export const transitions = {
  cut: { title: 'Без перехода', seconds: 0 },
  short: { title: 'Быстрый · 1 с', seconds: 1 },
  smooth: { title: 'Плавный · 3 с', seconds: 3 },
  club: { title: 'DJ · 6 с', seconds: 6, equalPower: true },
  long: { title: 'DJ · 10 с', seconds: 10, equalPower: true },
};

export function rampGains(progress, equalPower = false) {
  const p = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;
  if (equalPower && p > 0 && p < 1) {
    return { outgoing: Math.cos(p * Math.PI / 2), incoming: Math.sin(p * Math.PI / 2) };
  }
  return { outgoing: 1 - p, incoming: p };
}

export function remainingFade(media, seconds = CROSSFADE_SECONDS) {
  if (media.paused || media.ended || media.seeking || media.playbackRate !== 1) return 0;
  if (!Number.isFinite(media.duration) || media.duration < 2 || !(seconds > 0)) return 0;
  const left = media.duration - media.currentTime;
  return left >= .45 && left <= Math.min(seconds, media.duration / 2) ? left : 0;
}

/** iOS controls audible volume at the system level, even when volume is present in JS. */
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
