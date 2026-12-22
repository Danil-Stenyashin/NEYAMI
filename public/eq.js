/**
 * Эквалайзер: 5 полос на обеих деках плеера.
 * Web Audio подключается только когда эквалайзер впервые сдвинут с «Ровно»: до этого звук идёт
 * напрямую, как раньше. Громкость дек (на ней держатся DJ-переходы) работает и через эквалайзер.
 */
export const BANDS = [60, 230, 910, 3600, 14000];
export const BAND_LABELS = ['60 Гц', '230 Гц', '910 Гц', '3,6 кГц', '14 кГц'];
export const MAX_DB = 12;

export const PRESETS = {
  flat: { title: 'Ровно', gains: [0, 0, 0, 0, 0] },
  bass: { title: 'Больше басов', gains: [6, 4, 1, 0, 0] },
  vocal: { title: 'Голос', gains: [-2, -1, 3, 3, 1] },
  bright: { title: 'Ярче', gains: [0, 0, 0, 3, 5] },
  soft: { title: 'Мягче', gains: [2, 1, 0, -2, -4] },
  night: { title: 'Тихо ночью', gains: [-3, 0, 1, 0, -3] },
};

/** Приводит сохранённые значения к 5 числам в пределах ±12 дБ. */
export function normalizeGains(value) {
  const list = Array.isArray(value) ? value : [];
  return BANDS.map((_, i) => {
    const x = Number(list[i]);
    return Number.isFinite(x) ? Math.max(-MAX_DB, Math.min(MAX_DB, Math.round(x * 2) / 2)) : 0;
  });
}
export const isFlat = (gains) => gains.every((g) => Math.abs(g) < 0.01);
/** Запас по громкости, чтобы подъём полос не давал хрип: чем сильнее подъём, тем тише вход. */
export const preampDb = (gains) => -0.8 * Math.max(0, ...gains);
/** Какой готовой настройке соответствуют значения (или null — «своя»). */
export const presetOf = (gains) =>
  Object.keys(PRESETS).find((id) => PRESETS[id].gains.every((g, i) => g === gains[i])) ?? null;

export function createEq() {
  let ctx = null;
  let input = null;
  let filters = [];
  let gains = BANDS.map(() => 0);
  const decks = new Map(); // <audio> → источник Web Audio (или null, пока граф не создан)

  function connect(el) {
    if (!ctx || decks.get(el)) return;
    try {
      const source = ctx.createMediaElementSource(el);
      source.connect(input);
      decks.set(el, source);
    } catch { decks.set(el, null); }
  }
  function build() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return false;
    ctx = new Ctx({ latencyHint: 'playback' });
    input = ctx.createGain();
    filters = BANDS.map((frequency, i) => {
      const f = ctx.createBiquadFilter();
      f.type = i === 0 ? 'lowshelf' : i === BANDS.length - 1 ? 'highshelf' : 'peaking';
      f.frequency.value = frequency;
      f.Q.value = 1.1;
      return f;
    });
    [input, ...filters].reduce((a, b) => (a.connect(b), b)).connect(ctx.destination);
    for (const el of decks.keys()) connect(el);
    return true;
  }
  function apply() {
    if (!ctx) return;
    const t = ctx.currentTime;
    filters.forEach((f, i) => f.gain.setTargetAtTime(gains[i], t, 0.03));
    input.gain.setTargetAtTime(10 ** (preampDb(gains) / 20), t, 0.03);
  }
  return {
    get gains() { return gains.slice(); },
    get active() { return Boolean(ctx); },
    set(next) {
      gains = normalizeGains(next);
      if (!ctx && (isFlat(gains) || !build())) return;
      apply();
      this.resume();
    },
    /** Новая дека плеера (их бывает три во время плавного «Дальше»). */
    add(el) {
      if (decks.has(el)) return;
      decks.set(el, null);
      connect(el);
    },
    remove(el) {
      decks.get(el)?.disconnect();
      decks.delete(el);
    },
    /** Браузер запускает звук только после нажатия: зовём на любом жесте и при старте трека. */
    resume() { if (ctx?.state === 'suspended') ctx.resume().catch(() => {}); },
  };
}
