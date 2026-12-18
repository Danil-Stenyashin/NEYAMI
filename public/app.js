// NEYAMI — клиент. Hash-роутинг и два локальных медиаканала для перехода.
import { extractFeatures } from './audio-features.js';
import { scLink } from './cloud.js';
import { saved, savedTracks, toggleSaved, stream } from './offline.js';
import { transitions, DEFAULT_TRANSITION, remainingFade, rampGains, planMix, canControlDeckVolume } from './crossfade.js';
import { icon, hydrateIcons } from './icons.js';

// Часовой пояс — для «волны по контексту» (утро/вечер/выходные считаются по местному времени)
const TZ = new Date().getTimezoneOffset();

const $ = (sel, el = document) => el.querySelector(sel);
const view = $('#view');
let audio = $('#audio');
let spare = $('#audio-next');
const decks = [audio, spare];
const smoothSupported = canControlDeckVolume(spare);
let transition = DEFAULT_TRANSITION;
try {
  const key = localStorage.getItem('neyami.transition');
  if (Object.hasOwn(transitions, key)) transition = key;
  else if (localStorage.getItem('neyami.smooth') === 'off') transition = 'cut';
} catch { /* private browser */ }
const offlineReady = 'caches' in window && 'serviceWorker' in navigator && window.isSecureContext;
let returnRoute = null;
let localAvailable = false; // сервер запущен на этом компьютере — можно без пароля

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (sec) => {
  if (!Number.isFinite(sec)) return '0:00';
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

async function api(path, { method = 'GET', body, headers } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('Нет связи с сервером NEYAMI — проверьте, что он запущен и вы в той же сети');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Ошибка ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

const state = {
  me: null,
  settings: null,
  queue: [],          // [{track, reasons}]
  mode: null,         // 'wave' | 'mix' | 'bridge' | 'list' | 'preview'
  queueEpoch: 0,
  refill: null,
  moving: null,
  exhausted: false,
  seen: new Set(),    // треки, уже выданные волной в этой сессии
  bridge: null,       // {from, to, length}
  cur: null,          // текущий трек и трекинг прослушивания
};

// ============================================================
// Плеер + трекинг прослушивания (для волны и автодропа)
// ============================================================

/*
 * cur = {
 *   track, reasons, preview,
 *   segments: [[from,to]], segStart, lastT, seeks: [t],
 *   outcomeSent, programmaticSeek
 * }
 */
function closeSegment() {
  const c = state.cur;
  if (!c || c.segStart == null) return;
  // Отрезок, начатый с нашей же подсказки (быстрый поиск, кнопка ⤓), не засчитываем:
  // иначе алгоритм учился бы на собственных догадках и дроп «уползал» бы к началу.
  if (!c.segSuggested && c.lastT - c.segStart >= 0.5) c.segments.push([c.segStart, c.lastT]);
  c.segStart = null;
}

function flushListen() {
  const c = state.cur;
  if (!c || !state.me) return;
  closeSegment();
  const heardSec = c.segments.reduce((a, [f, t]) => a + (t - f), 0);
  if (heardSec >= 1 && audio.duration > 0) {
    api(`/api/tracks/${c.track.id}/listen`, {
      method: 'POST',
      body: { duration: audio.duration, segments: c.segments, seeks: c.seeks },
    }).catch(() => {});
  }
  c.segments = [];
  c.seeks = [];
}

function sendEvent(type, extra = {}) {
  if (!state.me || !state.cur) return;
  api('/api/events', {
    method: 'POST',
    body: { track_id: state.cur.track.id, type, position: audio.currentTime, duration: audio.duration, ...extra },
  }).catch(() => {});
}

/** Уход с текущего трека: фиксирует итог (дослушал / пропустил) и отправляет тепловую карту. */
function leaveCurrent() {
  const c = state.cur;
  if (!c) return { early: false };
  let early = false;
  if (!c.outcomeSent && !c.preview && c.playSent && audio.duration > 0) {
    const frac = audio.currentTime / audio.duration;
    if (frac >= 0.8) sendEvent('complete');
    else {
      sendEvent('skip');
      early = audio.currentTime < Math.min(30, audio.duration * 0.35);
    }
    c.outcomeSent = true;
  }
  flushListen();
  return { early };
}


function announcePlay() {
  const c = state.cur;
  if (!c || c.preview || c.playSent || audio.paused || audio.ended) return;
  c.playSent = true;
  sendEvent('play');
}

function selectCurrent(item, { startAt = 0, preview = false, uninterrupted = false } = {}) {
  const cur = (state.cur = {
    track: item.track, reasons: item.reasons ?? [], preview,
    segments: [], seeks: [], segStart: null, lastT: startAt,
    playSent: false, outcomeSent: false, programmaticSeek: startAt > 0, segSuggested: startAt > 0,
  });
  if (isWave()) state.seen.add(item.track.id); // считаем назначенные к воспроизведению, не предзагрузки
  renderPlayer();
  updateMediaSession(item.track);
  loadHeat(item.track);
  if (uninterrupted) {
    cur.segStart = cur.lastT = audio.currentTime;
    announcePlay();
    setToggle(!audio.paused);
    updateProgress();
  }
  return cur;
}
function playTrack(item, { startAt = 0, preview = false } = {}) {
  $('#view audio')?.pause();
  cancelMix();
  leaveCurrent();
  unlocking = false;
  const cur = selectCurrent(item, { startAt, preview });
  const deck = audio;
  const initialDuration = item.track.duration || 0;
  $('#p-time').textContent = fmt(startAt);
  $('#p-dur').textContent = fmt(initialDuration);
  if (!seekDragging) $('#p-seek').value = initialDuration > 0 ? Math.round((startAt / initialDuration) * 1000) : 0;
  deck.src = stream(item.track) + (startAt > 0 ? '#t=' + startAt.toFixed(1) : '');
  if (startAt > 0) {
    deck.addEventListener('loadedmetadata', () => {
      if (state.cur === cur && audio === deck && Math.abs(deck.currentTime - startAt) > 1) {
        cur.programmaticSeek = true;
        deck.currentTime = startAt;
      }
    }, { once: true });
  }
  setLoading(true);
  deck.play().catch(() => {
    if (state.cur === cur && audio === deck) { setToggle(false); setLoading(false); } // autoplay заблокирован
  });
  prepareMix();
  scheduleAnalysis(item.track, 4000);
}

// Две дорожки целиком местные и принадлежат обычному каталогу NEYAMI.
// В overlap не отправляем сегменты, автоскип или искусственный complete.
let readyNext = null;
let fade = null;
let prepareGeneration = 0;
function releaseIdle(deck) {
  deck.pause();
  deck.volume = 1;
  deck.removeAttribute('src');
  deck.load();
}
function cancelMix() {
  const cancelled = fade;
  if (cancelled?.timer) clearInterval(cancelled.timer);
  fade = null;
  prepareGeneration++;
  try { audio.volume = 1; } catch { /* unsupported */ }
  if (readyNext || cancelled) releaseIdle(spare);
  readyNext = null;
  if (cancelled?.started && cancelled.old === state.cur && !audio.paused && !audio.seeking && !audio.ended) {
    state.cur.segStart = state.cur.lastT = audio.currentTime;
  }
}
function canMixNow() {
  return smoothSupported && transitions[transition].seconds > 0 && state.cur && !state.cur.preview && !unlocking;
}
function prepareMix() {
  const item = state.queue[0];
  if (!canMixNow() || fade || !item || item.track.id === state.cur.track.id || item.track.id === failedPreload) return;
  if (readyNext === item) return;
  if (readyNext) cancelMix();
  readyNext = item;
  spare.preload = 'auto';
  spare.src = stream(item.track);
}
function tickMix() {
  if (!canMixNow() || fade || audio.paused) return;
  prepareMix();
  const next = readyNext;
  const preset = transitions[transition];
  if (!next || next !== state.queue[0] || spare.readyState < 2) return;
  // план считаем по свежим признакам звука: они могли прийти, пока трек играл
  const plan = planMix(state.cur.track, next.track, preset, audio.duration, spare.duration);
  const seconds = Math.min(plan.seconds, spare.duration / 2);
  const length = remainingFade(audio, seconds, plan.endAt);
  if (!length) return;
  const old = state.cur, outgoing = audio, incoming = spare, gen = prepareGeneration;
  let nextTime = 0;
  const f = { old, outgoing, incoming, next, started: false, timer: null };
  fade = f;
  incoming.volume = 0;
  if (plan.startAt > 0 && incoming.currentTime < plan.startAt) incoming.currentTime = plan.startAt; // без тишины в начале
  const abandon = () => { if (fade === f) cancelMix(); };
  incoming.play().then(() => {
    if (fade !== f || gen !== prepareGeneration) return;
    if (audio !== outgoing || old !== state.cur || next !== state.queue[0] || outgoing.paused || outgoing.seeking || outgoing.ended) return abandon();
    const span = remainingFade(outgoing, seconds, plan.endAt);
    if (!span) return abandon();
    closeSegment();
    const t0 = outgoing.currentTime;
    f.started = true;
    const update = () => {
      if (fade !== f) return;
      if (outgoing.seeking || (outgoing.paused && !outgoing.ended) || next !== state.queue[0] || incoming.paused || incoming.error) return abandon();
      // не гасить исходящий, когда входящая дорожка ещё не движется
      if (incoming.readyState < 2 || incoming.currentTime < nextTime) return abandon();
      nextTime = incoming.currentTime;
      const progress = (outgoing.currentTime - t0) / span;
      const gains = rampGains(progress, preset.equalPower);
      outgoing.volume = gains.outgoing;
      incoming.volume = gains.incoming;
      setMixStatus(true);
      if (progress >= 1 || outgoing.ended) finishMix(f);
    };
    f.timer = setInterval(update, 35);
    update();
  }).catch(() => {
    if (fade !== f) return;
    failedPreload = f.next.track.id;
    abandon();
  });
}
function finishMix(f) {
  if (fade !== f || !f.started || f.old !== state.cur || state.queue[0] !== f.next || f.incoming.paused) return false;
  clearInterval(f.timer);
  fade = null;
  readyNext = null;
  // трек доигран до конца звука — для волны это «дослушал», а не пропуск
  if (!f.old.outcomeSent && !f.old.preview && f.old.playSent) sendEvent('complete');
  f.old.outcomeSent = true;
  flushListen();
  audio = f.incoming;
  spare = f.outgoing;
  releaseIdle(spare);
  audio.volume = 1;
  state.queue.shift();
  selectCurrent(f.next, { uninterrupted: true });
  queueAfterStart();
  return true;
}
let mixUiFading = false;
function setMixStatus(active) {
  if (active === mixUiFading) return;
  mixUiFading = active;
  const badge = $('#p-mix');
  if (badge) badge.classList.toggle('hidden', !active);
}

// ---------- iPhone: «разблокировка» звука первым касанием ----------
// Safari разрешает звук только из жеста пользователя. Волна же сначала ходит на сервер,
// и play() после await был бы заблокирован. Поэтому при первом касании проигрываем
// тишину на том же <audio> — дальше он «разблокирован» навсегда.
let unlocked = false;
let unlocking = false;
let silentUrl = null;
function silentWav() {
  const n = 800;
  const buf = new ArrayBuffer(44 + n);
  const v = new DataView(buf);
  const str = (o, t) => [...t].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + n, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
  str(36, 'data'); v.setUint32(40, n, true);
  for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
function unlockAudio() {
  if (unlocked) return;
  unlocked = true;
  if (audio.src) return; // уже что-то играет — значит, разблокирован
  silentUrl = silentWav();
  unlocking = true;
  audio.src = silentUrl;
  audio.play().then(() => {
    if (audio.src === silentUrl) { audio.pause(); audio.removeAttribute('src'); }
  }).catch(() => {}).finally(() => { unlocking = false; });
}
for (const ev of ['touchend', 'click', 'keydown']) document.addEventListener(ev, unlockAudio, { capture: true });

// ---------- Экран блокировки, наушники, клавиши мультимедиа ----------
function updateMediaSession(track) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist.username,
      album: track.source === 'soundcloud' ? 'SoundCloud · NEYAMI' : 'NEYAMI',
      artwork: track.artwork ? [{ src: track.artwork, sizes: '300x300', type: 'image/jpeg' }] : [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      ],
    });
  } catch { /* старые браузеры */ }
}
if ('mediaSession' in navigator) {
  const handlers = {
    play: () => audio.play().catch(() => {}),
    pause: () => audio.pause(),
    nexttrack: () => (state.mode === 'preview' ? previewAction('no') : next()),
    previoustrack: () => { audio.currentTime = 0; },
    seekto: (d) => { if (Number.isFinite(d.seekTime)) audio.currentTime = d.seekTime; },
  };
  for (const [action, fn] of Object.entries(handlers)) {
    try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* не поддерживается */ }
  }
}
let lastPositionUpdate = 0;
function updatePositionState() {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  if (!(audio.duration > 0) || Date.now() - lastPositionUpdate < 1000) return;
  lastPositionUpdate = Date.now();
  try {
    navigator.mediaSession.setPositionState({ duration: audio.duration, position: Math.min(audio.currentTime, audio.duration), playbackRate: audio.playbackRate });
  } catch { /* ignore */ }
}

for (const deck of decks) {
  deck.addEventListener('waiting', () => { if (deck === audio && !unlocking) setLoading(true); });
  deck.addEventListener('playing', () => {
    if (deck !== audio || unlocking) return;
    setLoading(false);
    const c = state.cur;
    if (c && c.segStart == null && !fade?.started) c.segStart = c.lastT = audio.currentTime;
    if (c?.programmaticSeek && !audio.seeking) c.programmaticSeek = false;
    announcePlay();
    setToggle(true);
    $('.wave-btn')?.classList.add('playing');
  });
  deck.addEventListener('pause', () => {
    if (deck !== audio) return;
    setLoading(false);
    // на естественном конце событие ended само завершает overlap
    if (!audio.ended) cancelMix();
    closeSegment();
    if (!fade?.started) setMixStatus(false);
    setToggle(false);
    $('.wave-btn')?.classList.remove('playing');
  });
  deck.addEventListener('error', () => {
    if (deck !== audio && (readyNext || fade)) {
      // Помечаем неудачный preload: попытка обычного проигрывания остаётся на конце трека.
      if (readyNext) failedPreload = readyNext.track.id;
      cancelMix();
      setMixStatus(false);
    } else if (deck === audio && state.cur && !unlocking) {
      cancelMix();
      setLoading(false);
      state.cur.outcomeSent = true; // сетевую ошибку не учим как dislike
      setToggle(false);
      const t = state.cur.track;
      toast(t.source === 'soundcloud' ? 'SoundCloud не отдал этот трек — включаю следующий' : 'Не удалось воспроизвести трек');
      if (isWave() || state.queue.length) next();
    }
  });
  deck.addEventListener('timeupdate', () => {
    if (deck !== audio) return;
    updatePositionState();
    const c = state.cur;
    if (c && !audio.seeking && !audio.paused && !fade?.started) {
      if (c.segStart == null) c.segStart = audio.currentTime;
      c.lastT = audio.currentTime;
    }
    if (!fade?.started) setMixStatus(false);
    updateProgress();
    tickMix();
  });
  deck.addEventListener('seeking', () => {
    if (deck !== audio) return;
    closeSegment();
    cancelMix();
    setMixStatus(false);
  });
  deck.addEventListener('seeked', () => {
    if (deck !== audio || !state.cur) return;
    const c = state.cur;
    if (!c.programmaticSeek) c.seeks.push(audio.currentTime);
    c.segSuggested = c.programmaticSeek;
    c.programmaticSeek = false;
    c.segStart = audio.paused ? null : audio.currentTime;
    c.lastT = audio.currentTime;
  });
  deck.addEventListener('ended', () => {
    if (deck !== audio || unlocking || !state.cur) return;
    if (fade?.started && finishMix(fade)) return;
    cancelMix();
    setMixStatus(false);
    const c = state.cur;
    if (!c.outcomeSent && !c.preview && c.playSent) { sendEvent('complete'); c.outcomeSent = true; }
    if (!c.preview) next();
  });
}

function isWave() { return state.mode === 'wave' || state.mode === 'mix'; }
let failedPreload = null;
function invalidateQueue({ clear = false } = {}) {
  state.queueEpoch++;
  state.refill = null;
  state.moving = null;
  state.exhausted = false;
  failedPreload = null;
  cancelMix();
  setMixStatus(false);
  if (clear) state.queue = [];
}

function queueAfterStart() {
  failedPreload = null;
  setMixStatus(false);
  prefetch(state.queue[0]?.track);
  prepareMix();
  if (isWave() && state.queue.length < 3) void refillWave();
  if (location.hash.startsWith('#/wave')) renderQueue();
}

async function next({ refresh = false, starting = false } = {}) {
  if (state.moving) return state.moving;
  if (refresh && isWave()) invalidateQueue({ clear: true });
  cancelMix();
  setMixStatus(false);
  const { early } = leaveCurrent();
  if (!starting && state.mode === 'wave' && early && !refresh) invalidateQueue({ clear: true });
  const epoch = state.queueEpoch;
  const task = (async () => {
    // плейлист или поиск закончился — музыка не обрывается, дальше похожее
    if (!state.queue.length && state.mode === 'list' && state.me && !starting) {
      state.mode = 'wave';
      toast('Список закончился — дальше похожее');
    }
    if (!state.queue.length && isWave()) await refillWave({ starting, retry: true });
    if (state.queueEpoch !== epoch) return;
    const item = state.queue.shift();
    if (item) {
      playTrack(item);
      queueAfterStart();
    } else {
      audio.pause();
      state.cur = null;
      toast(state.mode === 'bridge' ? 'Мост пройден' : 'Очередь закончилась');
      renderPlayer();
      if (location.hash.startsWith('#/wave')) renderQueue();
    }
  })();
  state.moving = task;
  try { await task; }
  finally { if (state.moving === task) state.moving = null; }
}

function refillWave({ starting = false, retry = false } = {}) {
  if (!state.me || !isWave() || (state.exhausted && !retry)) return Promise.resolve();
  if (state.refill) return state.refill;
  const epoch = state.queueEpoch;
  const mode = state.mode;
  const user = state.me.id;
  const anchor = starting ? null : (state.queue.at(-1)?.track.id ?? state.cur?.track.id);
  const exclude = new Set([...state.seen, ...state.queue.map((i) => i.track.id)]);
  if (state.cur) exclude.add(state.cur.track.id);
  const query = new URLSearchParams({ count: mode === 'mix' ? '8' : '10', tz: String(TZ), exclude: [...exclude].slice(-300).join(',') });
  if (anchor && mode === 'mix') query.set('anchor', anchor);
  const task = (async () => {
    try {
      const data = await api('/api/wave' + (mode === 'mix' ? '/mix' : '') + '?' + query);
      if (epoch !== state.queueEpoch || mode !== state.mode || user !== state.me?.id) return;
      const blocked = new Set([...state.seen, ...state.queue.map((i) => i.track.id), state.cur?.track.id]);
      const added = data.items.filter((i) => { if (blocked.has(i.track.id)) return false; blocked.add(i.track.id); return true; });
      state.queue.push(...added);
      state.exhausted = !added.length;
      state.profile = data.profile;
      prepareMix();
      if (location.hash.startsWith('#/wave')) { renderQueue(); renderProfileChips(); }
    } catch (e) {
      if (epoch === state.queueEpoch) toast(e.message);
    }
  })();
  state.refill = task;
  task.finally(() => { if (state.refill === task) state.refill = null; });
  return task;
}

function startWave(mode = 'wave') {
  if (!state.me) return (location.hash = '#/login');
  invalidateQueue({ clear: true });
  state.seen.clear();
  state.mode = mode;
  if (location.hash === '#/likes') location.hash = '#/wave';
  if (location.hash.startsWith('#/wave')) renderQueue();
  return next({ starting: true });
}

function togglePlayback() {
  if (!state.cur) return;
  if (audio.paused) $('.cloud-player')?.replaceChildren();
  if (audio.paused) audio.play().catch(() => toast('Нажмите ещё раз, чтобы включить звук'));
  else audio.pause();
}
// ---------- плеер: UI ----------
function setToggle(playing) {
  $('#p-toggle').innerHTML = icon(playing ? 'pause' : 'play', 20);
  $('#p-toggle').title = playing ? 'Пауза' : 'Играть';
}
function setLoading(on) { $('#p-toggle').classList.toggle('loading', Boolean(on)); }

// ---------- SoundCloud: заранее в кеш и анализ звука для волны и Авто-DJ ----------
const prefetched = new Set();
function prefetch(track) {
  if (!track || track.source !== 'soundcloud' || prefetched.has(track.id) || !state.me) return;
  prefetched.add(track.id);
  api(`/api/tracks/${track.id}/prefetch`, { method: 'POST' })
    .then(() => scheduleAnalysis(track, 0))
    .catch(() => prefetched.delete(track.id));
}
// Признаки звука (темп, энергия, огибающая) считает браузер — один раз на трек для всех слушателей
const analysis = { queue: [], busy: false, done: new Set() };
const canAnalyze = !/iPhone|iPad|iPod|Android/i.test(navigator.userAgent) && (navigator.deviceMemory ?? 8) >= 4;
function scheduleAnalysis(track, delay) {
  if (!canAnalyze || !state.me || track.features || analysis.done.has(track.id)) return;
  analysis.done.add(track.id);
  setTimeout(() => { analysis.queue.push(track); void runAnalysis(); }, delay);
}
async function runAnalysis() {
  if (analysis.busy) return;
  const track = analysis.queue.shift();
  if (!track) return;
  analysis.busy = true;
  try {
    const res = await fetch(stream(track));
    if (!res.ok) throw new Error('stream');
    const info = await analyzeAudio(await res.blob());
    if (info?.features) {
      const { features } = await api(`/api/tracks/${track.id}/features`, { method: 'POST', body: info });
      for (const t of [track, state.cur?.track, ...state.queue.map((i) => i.track)]) if (t?.id === track.id) t.features = features;
      if (state.cur?.track.id === track.id) refreshHeat();
    }
  } catch { /* не критично: без анализа переход просто короче */ }
  finally {
    analysis.busy = false;
    setTimeout(runAnalysis, 500);
  }
}
function renderPlayer() {
  const c = state.cur;
  $('#player').classList.toggle('hidden', !c);
  if (!c) return;
  const t = c.track;
  $('#p-title').innerHTML = `${esc(t.title)} ${t.explicit ? '<span class="badge">18+</span>' : ''}`;
  $('#p-artist').innerHTML = `<a href="${artistHref(t)}">${esc(t.artist.username)}</a>`;
  const art = $('#p-art');
  art.hidden = !t.artwork;
  if (t.artwork) art.src = t.artwork; else art.removeAttribute('src');
  $('#p-like').innerHTML = icon(t.my_reaction > 0 ? 'heartFill' : 'heart');
  $('#p-like').classList.toggle('active', t.my_reaction > 0);
  $('#p-reasons').textContent = c.reasons.length ? 'Почему этот трек: ' + c.reasons.join(' · ') : '';
  $('#p-drop').title = `К лучшему моменту (${fmt(t.moment.start)})`;
}

function updateProgress() {
  const d = audio.duration;
  $('#p-time').textContent = fmt(audio.currentTime);
  $('#p-dur').textContent = fmt(d);
  if (d > 0 && !seekDragging) $('#p-seek').value = Math.round((audio.currentTime / d) * 1000);
}

let seekDragging = false;
$('#p-seek').addEventListener('input', () => { seekDragging = true; });
$('#p-seek').addEventListener('change', (e) => {
  seekDragging = false;
  if (audio.duration > 0) audio.currentTime = (e.target.value / 1000) * audio.duration;
});
$('#p-toggle').addEventListener('click', togglePlayback);
$('#p-next').addEventListener('click', () => state.mode === 'preview' ? previewAction('no') : next());
$('#p-drop').addEventListener('click', () => {
  const c = state.cur;
  if (!c) return;
  c.programmaticSeek = true; // переход к дропу — не сигнал для тепловой карты
  audio.currentTime = c.track.moment.start;
});
$('#p-like').addEventListener('click', async () => {
  const c = state.cur;
  if (!c) return;
  await react(c.track, c.track.my_reaction > 0 ? 0 : 1);
  renderPlayer();
});
$('#p-dislike').addEventListener('click', async () => {
  const c = state.cur;
  if (!c) return;
  await react(c.track, -1);
  toast('Понял, такого меньше');
  next({ refresh: true });
});

// Переход между треками: выбор прямо в плеере, запоминается на устройстве
{
  const select = $('#p-transition');
  select.innerHTML = Object.entries(transitions).map(([id, preset]) => `<option value="${id}">${preset.title}</option>`).join('');
  select.value = smoothSupported ? transition : 'cut';
  select.disabled = !smoothSupported;
  if (!smoothSupported) select.title = 'На этом устройстве браузер не даёт управлять громкостью — без сведения';
  select.onchange = (e) => {
    cancelMix();
    setMixStatus(false);
    transition = e.target.value;
    try { localStorage.setItem('neyami.transition', transition); } catch { /* private browser */ }
    toast(transition === 'auto' ? 'Авто-DJ: длина сведения по темпу и энергии, без тишины между треками' : 'Переход: ' + transitions[transition].title);
    prepareMix();
  };
}

// Огибающая файла, или прежняя тепловая карта для треков без признаков.
let heatFrame = null;
async function loadHeat(track) {
  const frame = { cur: state.cur, track, heat: null };
  heatFrame = frame;
  refreshHeat();
  try {
    const { heat, moment } = await api(`/api/tracks/${track.id}/heat`);
    if (heatFrame !== frame || state.cur !== frame.cur) return;
    track.moment = moment;
    frame.heat = heat;
    refreshHeat();
  } catch { /* при недоступности статистики сохраняем волну файла */ }
}

function refreshHeat() {
  const canvas = $('#p-heat');
  if (heatFrame?.cur !== state.cur || !heatFrame) {
    canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    return;
  }
  const { track, heat } = heatFrame;
  const waveform = track.features?.waveform;
  canvas.title = waveform ? 'Форма звука; отмечен лучший момент' : 'Где слушают чаще; отмечен лучший момент';
  drawHeat(canvas, waveform ?? heat?.heard ?? [], track.moment, track.duration || audio.duration, Boolean(waveform));
}
addEventListener('resize', refreshHeat);

function drawHeat(canvas, bins, moment, duration, waveform) {
  const ctx = canvas.getContext('2d');
  const w = (canvas.width = Math.round(canvas.clientWidth * devicePixelRatio));
  const h = (canvas.height = Math.round(canvas.clientHeight * devicePixelRatio));
  ctx.clearRect(0, 0, w, h);
  if (!w || !h || !bins.length) return;
  const css = getComputedStyle(document.documentElement);
  const accent = css.getPropertyValue('--accent').trim() || '#c96442';
  const faint = css.getPropertyValue('--faint').trim() || '#a9a69c';
  const max = Math.max(1, ...bins), bw = w / bins.length;
  const x0 = duration > 0 && moment ? Math.max(0, Math.min(w, moment.start / duration * w)) : -1;
  const x1 = duration > 0 && moment ? Math.max(0, Math.min(w, moment.end / duration * w)) : -1;
  bins.forEach((v, i) => {
    const x = i * bw, bh = Math.max(1, (v / max) * (waveform ? 0.9 : 1) * h);
    const marked = x0 >= 0 && x + bw >= x0 && x <= x1;
    ctx.globalAlpha = marked ? 0.7 : 0.45;
    ctx.fillStyle = marked ? accent : faint;
    ctx.fillRect(x, waveform ? (h - bh) / 2 : h - bh, Math.max(1, bw - devicePixelRatio), bh);
  });
  if (x0 >= 0) {
    ctx.globalAlpha = 1;
    ctx.fillStyle = accent;
    ctx.fillRect(Math.min(w - 1, x0), 0, 1.5 * devicePixelRatio, h);
  }
  ctx.globalAlpha = 1;
}

async function react(track, value) {
  if (!state.me) { location.hash = '#/login'; return; }
  try {
    const { track: upd } = await api(`/api/tracks/${track.id}/react`, { method: 'POST', body: { value } });
    track.my_reaction = upd.my_reaction;
    track.likes = upd.likes;
  } catch (e) { toast(e.message); }
}

// ============================================================
// Отрисовка списков треков
// ============================================================

// Артист SoundCloud открывается поиском по SoundCloud, свой — страницей профиля
const artistHref = (t) => t.source === 'soundcloud'
  ? '#/search/' + encodeURIComponent(t.artist.username) : '#/u/' + encodeURIComponent(t.artist.username);
const plays = (n) => n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + ' млн' : n >= 1e3 ? Math.round(n / 1e3) + ' тыс' : String(n);

function trackRow(item, idx) {
  const t = item.track;
  const sc = t.source === 'soundcloud';
  const isMine = state.me && state.me.id === t.artist.id && !sc;
  const now = state.cur?.track.id === t.id;
  const liked = t.my_reaction > 0;
  const cover = t.artwork ? `<img src="${esc(t.artwork)}" alt="" loading="lazy">` : '';
  // такие треки правообладатель разрешает слушать только в приложении SoundCloud — ведём туда
  const play = t.drm && t.link
    ? `<a class="play ${t.artwork ? 'cover' : ''}" href="${esc(t.link)}" target="_blank" rel="noopener noreferrer" title="Слушать на SoundCloud">${cover}${icon('external', 16)}</a>`
    : `<button class="play ${t.artwork ? 'cover' : ''}" data-act="play" title="Играть">${cover}${icon('play', 16)}</button>`;
  return `
  <div class="track ${now ? 'now' : ''} ${t.drm ? 'drm' : ''}" data-idx="${idx}">
    ${play}
    <div class="meta">
      <div class="title">${esc(t.title)} ${t.explicit ? '<span class="badge">18+</span>' : ''}${t.preview ? ' <span class="badge" title="SoundCloud отдаёт только 30 секунд">превью</span>' : ''}${t.drm ? ' <span class="badge" title="Правообладатель разрешает слушать этот трек только в приложении SoundCloud">только в SoundCloud</span>' : ''}</div>
      <div class="sub">
        <a href="${artistHref(t)}">${esc(t.artist.username)}</a>
        <span>${fmt(t.duration)}</span>
        ${t.features?.bpm ? `<span title="Темп, определён анализом звука">${t.features.bpm} BPM</span>` : ''}
        ${sc && t.sc_plays ? `<span title="Прослушиваний на SoundCloud">${icon('play', 11)}${plays(t.sc_plays)}</span>` : ''}
        ${t.tags.slice(0, 3).map((g) => `<a class="chip tag" href="#/tag/${encodeURIComponent(g)}">#${esc(g)}</a>`).join('')}
      </div>
      ${item.reasons?.length ? `<div class="why" title="${esc(item.reasons.join(' · '))}">${esc(item.reasons[0])}</div>` : ''}
    </div>
    <div class="actions">
      ${offlineReady && !t.drm ? `<button data-act="save" class="icon-btn ${saved.has(t.version) ? 'active' : ''}" title="${saved.has(t.version) ? 'Убрать с устройства' : 'Сохранить на устройстве'}">${icon(saved.has(t.version) ? 'check' : 'download')}</button>` : ''}
      ${t.drm ? '' : `<button data-act="drop" class="icon-btn opt" title="С лучшего момента (${fmt(t.moment.start)})">${icon('target')}</button>`}
      <button data-act="like" class="icon-btn ${liked ? 'active' : ''}" title="Нравится">${icon(liked ? 'heartFill' : 'heart')}</button>
      ${isMine ? `<button data-act="delete" class="icon-btn opt" title="Удалить">${icon('trash')}</button>`
        : sc && t.link ? `<a class="icon-btn opt" href="${esc(t.link)}" target="_blank" rel="noopener noreferrer" title="Открыть на SoundCloud">${icon('external')}</a>`
        : `<button data-act="report" class="icon-btn opt" title="Пожаловаться на нарушение закона">${icon('flag')}</button>`}
    </div>
  </div>`;
}

function renderTrackList(container, items, { mode = 'list' } = {}) {
  if (!items.length) {
    container.innerHTML = '<p class="empty">Пока пусто.</p>';
    return;
  }
  container.innerHTML = `<div class="tracks">${items.map(trackRow).join('')}</div>`;
  container.onclick = async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const idx = Number(btn.closest('.track').dataset.idx);
    const item = items[idx];
    const act = btn.dataset.act;
    if (act === 'play' || act === 'drop') {
      invalidateQueue({ clear: true });
      state.mode = mode ?? 'list';
      state.queue = items.slice(idx + 1);
      playTrack(item, { startAt: act === 'drop' ? item.track.moment.start : 0 });
      queueAfterStart();
      if (container.isConnected && !location.hash.startsWith('#/wave')) renderTrackList(container, items, { mode });
    } else if (act === 'save') {
      btn.disabled = true;
      try {
        const added = await toggleSaved(item.track);
        toast(added ? 'Сохранено на устройстве' : 'Удалено из кеша');
        if (container.isConnected) {
          if (location.hash === '#/saved') await renderSaved();
          else renderTrackList(container, items, { mode });
        }
      } catch (error) {
        toast(error.name === 'QuotaExceededError' ? 'На устройстве недостаточно места' : 'Не удалось изменить кеш. Проверьте соединение и место на диске.');
      } finally { btn.disabled = false; }
    } else if (act === 'like') {
      await react(item.track, item.track.my_reaction > 0 ? 0 : 1);
      renderTrackList(container, items, { mode });
      if (state.cur?.track.id === item.track.id) { state.cur.track.my_reaction = item.track.my_reaction; renderPlayer(); }
    } else if (act === 'delete') {
      if (!confirm(`Удалить «${item.track.title}»?`)) return;
      try { await api(`/api/tracks/${item.track.id}`, { method: 'DELETE' }); }
      catch (er) { toast(er.message); return; }
      if (saved.has(item.track.version)) await toggleSaved(item.track).catch(() => toast('Очистите кеш вручную'));
      items.splice(idx, 1);
      renderTrackList(container, items, { mode });
    } else if (act === 'report') {
      reportTrack(item.track);
    }
  };
}

async function reportTrack(track) {
  if (!state.me) return (location.hash = '#/login');
  const reason = prompt(
    'Жалобы принимаются только на нарушения закона или прав — не на «не нравится».\n' +
    'Введите: copyright (авторские права), illegal (незаконный контент), spam, impersonation (выдаёт себя за другого)',
  );
  if (!reason) return;
  try {
    await api(`/api/tracks/${track.id}/report`, { method: 'POST', body: { reason: reason.trim() } });
    toast('Жалоба отправлена');
  } catch (e) { toast(e.message); }
}

// ============================================================
// Страницы
// ============================================================

const routes = {
  wave: renderWave,
  quick: renderQuick,
  sources: renderSoundCloud,
  search: renderSearch,
  open: renderOpen,
  playlist: renderPlaylist,
  likes: () => requireLogin() && renderList('Мне нравится', '/api/likes', { mix: true }),
  saved: renderSaved,
  taste: renderTaste,
  mine: renderMine,
  upload: renderUpload,
  new: () => renderList('Новое', '/api/tracks'),
  top: () => renderList('Лучшее', '/api/tracks?sort=top'),
  following: () => requireLogin() && renderList('Новое от подписок', '/api/tracks?feed=following'),
  tag: (tag) => renderList(`#${tag}`, `/api/tracks?tag=${encodeURIComponent(tag)}`),
  u: renderProfile,
  login: renderLogin,
};

function requireLogin() {
  if (state.me) return true;
  returnRoute = location.hash;
  lastPage = null;
  location.replace('#/login');
  return false;
}

let lastPage = null;
const trail = [];
const back = $('#back');
back.onclick = () => {
  const target = trail.pop() || '#/wave';
  lastPage = target;
  location.replace(target);
};
async function router() {
  const here = location.hash.split('?')[0] || '#/wave';
  if (lastPage && lastPage !== here && lastPage !== '#/login') {
    if (trail.at(-1) === here) trail.pop();
    else trail.push(lastPage);
    if (trail.length > 50) trail.shift();
  }
  if (trail.at(-1) === here) trail.pop();
  lastPage = here;
  back.disabled = !trail.length && here === '#/wave';
  window.scrollTo(0, 0);
  const [name, ...rest] = (location.hash.replace(/^#\/?/, '').split('?')[0] || 'wave').split('/');
  let arg;
  try { arg = decodeURIComponent(rest.join('/')); } catch { arg = ''; }
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('on', a.dataset.nav === name));
  if (state.mode === 'preview' && name !== 'quick') stopPreview();
  const fn = Object.hasOwn(routes, name) ? routes[name] : routes.wave;
  view.innerHTML = '<p class="muted">Загрузка…</p>';
  try { await fn(arg); } catch (e) { view.innerHTML = `<p class="muted">${esc(e.message)}</p>`; }
}

async function renderSaved() {
  const page = document.createElement('section');
  view.replaceChildren(page);
  page.innerHTML = '<h1>На устройстве</h1><p class="muted">Для кеша откройте приложение через localhost или HTTPS.</p>';
  if (!offlineReady) return;
  const items = await savedTracks();
  if (!page.isConnected) return;
  const mb = items.reduce((sum, i) => sum + i.bytes, 0) / 1048576;
  page.innerHTML = `<h1>На устройстве</h1><p class="lead">${mb.toFixed(1)} МБ · Кеш доступен всем в этом профиле браузера, даже после выхода.</p><div id="saved-list"></div>`;
  if (items.length) renderTrackList($('#saved-list'), items);
  else $('#saved-list').innerHTML = '<p>Нажмите на стрелку вниз рядом с треком в <a href="#/new">библиотеке</a>, чтобы слушать без сети.</p>';
}

async function renderList(title, url, { mix = false } = {}) {
  const route = location.hash;
  const { tracks } = await api(url);
  if (route !== location.hash) return;
  view.innerHTML = `<h1>${esc(title)}</h1>${mix && tracks.length ? `<div class="row list-head"><button id="likes-play" class="primary">${icon('play', 16)} Слушать</button><button id="likes-mix" class="wave-mix">${icon('mix', 17)} Микс из лайков</button></div>` : ''}<div id="list"></div>`;
  const items = tracks.map((track) => ({ track }));
  if ($('#likes-mix')) $('#likes-mix').onclick = () => startWave('mix');
  if ($('#likes-play')) $('#likes-play').onclick = () => playList(items, 0);
  renderTrackList($('#list'), items);
  if (!tracks.length && url === '/api/likes') $('#list').innerHTML = '<p class="empty">Здесь появятся треки с сердечком. Подключите <a href="#/sources">SoundCloud</a> — и лайки оттуда придут сами.</p>';
}

/** Играть список с позиции; когда список кончится, музыка продолжится волной. */
function playList(items, idx = 0) {
  const start = items[idx];
  items = items.filter((item) => !item.track.drm); // треки только для приложения SoundCloud пропускаем
  if (!items.length) return;
  idx = Math.max(0, items.indexOf(start));
  invalidateQueue({ clear: true });
  state.mode = 'list';
  state.queue = items.slice(idx + 1);
  playTrack(items[idx]);
  queueAfterStart();
}
const shuffled = (list) => {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

/** Список с подгрузкой страниц: поиск, лайки, треки профиля. load(cursor) → { tracks, next } */
async function pagedList(container, load, { empty = 'Ничего не нашлось.', head = true } = {}) {
  const items = [];
  let cursor = null;
  let loading = false;
  const bar = document.createElement('div');
  bar.className = 'row list-head';
  const list = document.createElement('div');
  const foot = document.createElement('div');
  foot.className = 'list-foot';
  container.replaceChildren(bar, list, foot);
  async function more() {
    if (loading) return;
    loading = true;
    foot.innerHTML = '<p class="muted">Загрузка…</p>';
    try {
      const data = await load(cursor);
      if (!container.isConnected) return;
      const known = new Set(items.map((i) => i.track.id));
      items.push(...data.tracks.filter((t) => !known.has(t.id)).map((track) => ({ track })));
      cursor = data.next ?? null;
      renderTrackList(list, items);
      bar.innerHTML = head && items.length > 1 ? `<button class="primary" data-all>${icon('play', 16)} Слушать</button>
        <button class="ghost" data-shuffle>Вперемешку</button>` : '';
      foot.innerHTML = cursor !== null ? '<button class="ghost" data-more>Показать ещё</button>'
        : items.length ? '' : `<p class="muted">${esc(empty)}</p>`;
    } catch (e) {
      if (container.isConnected) foot.innerHTML = `<p class="muted">${esc(e.message)}</p><button class="ghost" data-more>Повторить</button>`;
    } finally { loading = false; }
  }
  bar.onclick = (e) => {
    if (e.target.closest('[data-all]')) playList(items, 0);
    if (e.target.closest('[data-shuffle]')) playList(shuffled(items), 0);
  };
  foot.onclick = (e) => { if (e.target.closest('[data-more]')) void more(); };
  await more();
  return items;
}

// ---------- SoundCloud: поиск, ссылки, профиль, плейлисты — всё играет в плеере NEYAMI ----------
function pauseMain() { cancelMix(); audio.pause(); }

async function renderSearch(q) {
  const link = scLink(q);
  if (link) return renderOpen(link);
  if (!requireLogin()) return;
  const enc = encodeURIComponent(q);
  view.innerHTML = `<h1>${esc(q)}</h1><p class="lead">Поиск по SoundCloud</p><div id="sc-results"></div><section id="local-results"></section>`;
  api('/api/tracks?q=' + enc).then(({ tracks }) => {
    const box = $('#local-results');
    if (!box || !tracks.length) return;
    box.innerHTML = '<h2>В ваших треках</h2><div></div>';
    renderTrackList(box.lastElementChild, tracks.map((track) => ({ track })));
  }).catch(() => {});
  await pagedList($('#sc-results'), (offset) => api(`/api/sc/search?q=${enc}&offset=${offset ?? 0}`),
    { empty: 'SoundCloud ничего не нашёл. Попробуйте иначе написать название.' });
}

async function renderOpen(link) {
  if (!requireLogin()) return;
  const route = location.hash;
  const data = await api('/api/sc/open', { method: 'POST', body: { url: link } });
  if (route !== location.hash) return;
  const items = data.tracks.map((track) => ({ track }));
  const kind = { track: 'Трек', playlist: 'Плейлист', user: 'Артист' }[data.kind] ?? '';
  view.innerHTML = `<p class="eyebrow">${kind} · SoundCloud</p><h1>${esc(data.title)}</h1><div id="open-list"></div>`;
  if (!items.length) { $('#open-list').innerHTML = '<p class="empty">Здесь нет доступных треков.</p>'; return; }
  await pagedList($('#open-list'), async () => ({ tracks: data.tracks, next: null }));
  if (data.kind !== 'track') return;
  // одиночный трек — сразу играем, дальше продолжит волна
  if (items[0].track.drm) toast('Этот трек правообладатель разрешает слушать только в приложении SoundCloud');
  else playList(items, 0);
}

async function renderPlaylist(id) {
  if (!requireLogin()) return;
  const route = location.hash;
  const { playlist, tracks } = await api('/api/sc/playlists/' + encodeURIComponent(id));
  if (route !== location.hash) return;
  view.innerHTML = `<p class="eyebrow">Плейлист${playlist.artist ? ' · ' + esc(playlist.artist) : ''}</p><h1>${esc(playlist.title)}</h1><div id="pl-list"></div>`;
  await pagedList($('#pl-list'), async () => ({ tracks, next: null }), { empty: 'В плейлисте нет доступных треков.' });
}

async function renderSoundCloud() {
  if (!requireLogin()) return;
  const route = location.hash;
  const { profile } = await api('/api/sc/profile');
  if (route !== location.hash) return;
  view.innerHTML = `
    <h1>SoundCloud</h1>
    <form id="sc-find" class="row find"><input type="text" name="q" required maxlength="500" placeholder="Трек, артист или ссылка SoundCloud" aria-label="Поиск по SoundCloud" autocomplete="off">
      <button class="primary">Найти</button></form>
    <section id="sc-profile"></section>`;
  $('#sc-find').onsubmit = (e) => {
    e.preventDefault();
    goSearch(e.target.q.value);
  };
  const box = $('#sc-profile');
  if (!profile) {
    box.innerHTML = `
      <div class="card connect">
        <h2>Ваш SoundCloud</h2>
        <p class="muted">Вставьте ссылку на свой профиль. Лайки и плейлисты появятся в NEYAMI, а волна начнёт учитывать ваш вкус. Пароль не нужен, лайки обновляются сами.</p>
        <form class="row" id="sc-link"><input type="text" name="profile" required placeholder="soundcloud.com/ваше-имя" aria-label="Ссылка на профиль SoundCloud" autocomplete="off">
          <button class="primary">Подключить</button></form>
        <p role="alert" class="muted" id="sc-link-err"></p>
      </div>`;
    $('#sc-link').onsubmit = async (e) => {
      e.preventDefault();
      const form = e.target;
      const button = form.querySelector('button');
      button.disabled = true;
      button.textContent = 'Подключаю…';
      try {
        const result = await api('/api/sc/profile', { method: 'PUT', body: { profile: form.profile.value } });
        toast(result.added ? `Готово. Лайков перенесено: ${result.added}` : 'Профиль подключён');
        state.profile = null;
        if (location.hash === route) await renderSoundCloud();
      } catch (err) {
        $('#sc-link-err').textContent = err.message;
        button.disabled = false;
        button.textContent = 'Подключить';
      }
    };
    return;
  }
  box.innerHTML = `
    <div class="row profile-bar">
      <a class="who" href="https://soundcloud.com/${encodeURIComponent(profile.slug)}" target="_blank" rel="noopener noreferrer">
        <span class="avatar">${esc(profile.name.slice(0, 1).toUpperCase())}</span><span>${esc(profile.name)}</span></a>
      <span class="grow"></span>
      <button class="ghost" id="sc-sync" title="Забрать новые лайки">${icon('rotate', 16)} Обновить</button>
      <button class="ghost" id="sc-unlink">Отключить</button>
    </div>
    <div class="tabs" role="tablist">
      <button data-tab="likes" role="tab">Лайки</button>
      <button data-tab="playlists" role="tab">Плейлисты</button>
      <button data-tab="tracks" role="tab">Треки</button>
    </div>
    <div id="sc-tab"></div>`;
  $('#sc-sync').onclick = async (e) => {
    e.currentTarget.disabled = true;
    try {
      const r = await api('/api/sc/sync', { method: 'POST' });
      toast(r.added ? `Новых лайков: ${r.added}` : 'Новых лайков нет');
    } catch (err) { toast(err.message); }
    finally { if ($('#sc-sync')) $('#sc-sync').disabled = false; }
  };
  $('#sc-unlink').onclick = async () => {
    if (!confirm('Отключить профиль SoundCloud? Уже перенесённые лайки останутся в «Мне нравится».')) return;
    await api('/api/sc/profile', { method: 'DELETE' }).catch((err) => toast(err.message));
    if (location.hash === route) await renderSoundCloud();
  };
  const tab = $('#sc-tab');
  const show = async (key) => {
    for (const b of view.querySelectorAll('[data-tab]')) b.classList.toggle('on', b.dataset.tab === key);
    tab.dataset.key = key;
    if (key === 'playlists') {
      tab.innerHTML = '<p class="muted">Загрузка…</p>';
      try {
        const { playlists } = await api('/api/sc/library/playlists');
        if (tab.dataset.key !== key) return;
        tab.innerHTML = playlists.length ? `<div class="grid">${playlists.map((p) => `
          <a class="tile" href="#/playlist/${encodeURIComponent(p.id)}">
            <span class="tile-art">${p.artwork ? `<img src="${esc(p.artwork)}" alt="" loading="lazy">` : icon('list', 28)}</span>
            <span class="tile-title">${esc(p.title)}</span>
            <span class="muted">${p.count} ${p.artist ? '· ' + esc(p.artist) : ''}</span></a>`).join('')}</div>`
          : '<p class="empty">Открытых плейлистов нет.</p>';
      } catch (err) { tab.innerHTML = `<p class="muted">${esc(err.message)}</p>`; }
      return;
    }
    await pagedList(tab, (next) => api(`/api/sc/library/${key}` + (next ? '?next=' + encodeURIComponent(next) : '')),
      { empty: key === 'likes' ? 'Лайков пока нет или они скрыты настройками приватности.' : 'Своих треков нет.' });
  };
  view.querySelector('.tabs').onclick = (e) => { const b = e.target.closest('[data-tab]'); if (b) void show(b.dataset.tab); };
  await show('likes');
}

/** Свои загрузки и архив прошлых версий — отдельно от SoundCloud. */
async function renderMine() {
  if (!requireLogin()) return;
  const route = location.hash;
  const [{ tracks }, legacy] = await Promise.all([
    api('/api/tracks?user=' + encodeURIComponent(state.me.username)), api('/api/legacy').catch(() => ({ files: [], links: [] })),
  ]);
  if (route !== location.hash) return;
  view.innerHTML = `<h1>Мои треки</h1>
    <p class="lead">Своя музыка: файлы с компьютера. Они играют в волне вместе с SoundCloud.</p>
    <div class="row"><a class="cta" href="#/upload">${icon('plus')} Добавить музыку</a></div>
    <div id="list"></div>`;
  renderTrackList($('#list'), tracks.map((track) => ({ track })));
  if (!tracks.length) $('#list').innerHTML = '';
  const { files, links } = legacy;
  if (!(files.length || links.length)) return;
  const details = document.createElement('details');
  details.className = 'tuning';
  details.innerHTML = `<summary>Архив прежней версии · ${files.length + links.length}</summary>
    <audio controls hidden></audio>
    ${files.map((f) => `<p><button class="ghost" data-old="${f.id}">${icon('play')} ${esc(f.title)}</button></p>`).join('')}
    ${links.map((f) => `<p><a target="_blank" rel="noopener noreferrer" href="${esc(f.source_url)}">${esc(f.title)} ↗</a></p>`).join('')}`;
  const old = details.querySelector('audio');
  old.onplay = pauseMain;
  details.onclick = (e) => {
    const btn = e.target.closest('[data-old]');
    if (!btn) return;
    old.hidden = false;
    old.src = '/api/legacy/' + btn.dataset.old;
    old.play().catch(() => toast('Файл недоступен'));
  };
  view.append(details);
}

// ---------- Волна ----------
// Настройки волны сохраняются с небольшой задержкой; изменения копятся и уходят одним запросом
let pendingSettings = {};
let settingsTimer;
function saveSettings(patch, { refill = true } = {}) {
  Object.assign(state.settings ?? (state.settings = {}), patch);
  Object.assign(pendingSettings, patch);
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(async () => {
    const body = pendingSettings;
    pendingSettings = {};
    await api('/api/wave/settings', { method: 'PUT', body }).catch((e) => toast(e.message));
    if (refill && isWave()) { invalidateQueue({ clear: true }); void refillWave(); }
  }, 350);
}

const GENRES = [['lofi', 'Lo-fi'], ['house', 'House'], ['techno', 'Techno'], ['drum-and-bass', 'Drum & Bass'],
  ['hip-hop', 'Хип-хоп'], ['phonk', 'Phonk'], ['ambient', 'Ambient'], ['indie', 'Indie'], ['pop', 'Pop'],
  ['rock', 'Rock'], ['jazz', 'Jazz'], ['rnb', 'R&B'], ['electronic', 'Electronic'], ['classical', 'Классика']];

// A stack of continuous wave traces, drawn at the layout's native resolution.
function waveArt() {
  const traces = Array.from({ length: 44 }, (_, i) => {
    const t = i / 43;
    const points = Array.from({ length: 161 }, (_, j) => {
      const x = j / 160;
      const amp = Math.sin(Math.PI * x) ** .86;
      const y = 110 + amp * (56 * Math.sin(8 * x - 2.4 * t) + 32 * Math.sin(13 * x + 3 * t) + 62 * (t - .5));
      return (j ? 'L' : 'M') + (x * 500).toFixed(1) + ' ' + y.toFixed(1);
    });
    return `<path d="${points.join('')}" opacity="${.36 + .6 * t}"/>`;
  });
  return `<svg class="wave-art" viewBox="0 0 500 220" fill="none" stroke="currentColor" aria-hidden="true">${traces.join('')}</svg>`;
}
const artwork = waveArt();

async function renderWave() {
  if (!state.me) {
    view.innerHTML = `
      <section class="welcome">
        ${artwork}
        <h1>Моя волна</h1>
        <p>Весь SoundCloud, DJ-переходы и подборка,<br>которая меняется вместе с вашим вкусом.</p>
        <div class="row"><a class="cta" href="#/login">${icon('play')} Начать слушать</a></div>
      </section>`;
    return;
  }
  const route = location.hash;
  const [settings, { tags }, probe] = await Promise.all([
    state.settings || api('/api/wave/settings').then(data => data.settings),
    api('/api/tags'), state.mode ? { items: [1] } : api(`/api/wave?count=1&tz=${TZ}`),
  ]);
  if (route !== location.hash || !state.me) return;
  const s = state.settings = settings;
  if (probe.profile) state.profile = probe.profile;
  const empty = !probe.items.length;
  view.innerHTML = `
    <section class="hero">
      ${artwork}
      <h1>Моя волна</h1>
      <div class="row wave-actions ${empty ? 'hidden' : ''}">
        <button class="primary wave-btn" id="wave-start">
          ${icon(state.mode === 'wave' ? 'rotate' : 'play', 18)}<span>${state.mode === 'wave' ? 'Заново' : 'Слушать'}</span>
        </button>
        <button class="wave-mix" id="mix-start">${icon('heart', 17)} Микс из лайков</button>
      </div>
      ${empty ? `<p class="lead">Что включить для начала? Выберите пару жанров — дальше волна подстроится сама.</p>
        <div class="chips genres" id="genres">${GENRES.map(([tag, title]) => `<button type="button" class="chip" data-tag="${tag}" aria-pressed="false">${title}</button>`).join('')}</div>
        <div class="row center"><button class="primary" id="genres-start" disabled>${icon('play', 16)} Начать волну</button></div>
        <p class="muted small">или <a href="#/sources">подключите свой SoundCloud</a> — волна возьмёт ваши лайки</p>` : ''}
      <div id="context-line" class="ctx-line"></div>
    </section>

    <details class="tuning"><summary>Настроить волну</summary>
    <section class="tune">
      <div class="slider">
        <div class="labels"><span>Любимое</span><span>Новое</span></div>
        <input type="range" id="discovery" min="0" max="100" value="${Math.round(s.discovery * 100)}" aria-label="Любимое или новое">
      </div>
      <div class="slider">
        <div class="labels"><span>Популярное</span><span>Андеграунд</span></div>
        <input type="range" id="underground" min="0" max="100" value="${Math.round(s.underground * 100)}" aria-label="Популярное или андеграунд">
      </div>
    </section>

    <section class="bridge">
      <div class="row">
        <span class="bridge-label">Мост</span>
        <input type="text" id="b-from" list="tags" placeholder="от, напр. lofi" value="${esc(state.bridge?.from ?? '')}">
        <span class="muted">→</span>
        <input type="text" id="b-to" list="tags" placeholder="к, напр. techno" value="${esc(state.bridge?.to ?? '')}">
        <select id="b-len" aria-label="Длина моста">${[5, 8, 12, 20].map((n) => `<option ${n === (state.bridge?.length ?? 8) ? 'selected' : ''}>${n}</option>`).join('')}</select>
        <button id="b-go" class="ghost" title="Плавный переход от одного настроения к другому">Построить</button>
      </div>
      <datalist id="tags">${tags.map((t) => `<option value="${esc(t.tag)}">${t.count}</option>`).join('')}</datalist>
    </section>

    </details>
    <h2 id="queue-title">Дальше</h2>
    <div id="queue"></div>`;

  $('#wave-start').onclick = () => startWave();
  $('#mix-start').onclick = () => startWave('mix');
  if (empty) {
    const box = $('#genres');
    const go = $('#genres-start');
    box.onclick = (e) => {
      const chip = e.target.closest('[data-tag]');
      if (!chip) return;
      chip.setAttribute('aria-pressed', String(chip.getAttribute('aria-pressed') !== 'true'));
      go.disabled = !box.querySelector('[aria-pressed=true]');
    };
    go.onclick = async () => {
      const tags = [...box.querySelectorAll('[aria-pressed=true]')].map((b) => b.dataset.tag);
      go.disabled = true;
      go.textContent = 'Подбираю треки…';
      try {
        await api('/api/sc/start', { method: 'POST', body: { tags } });
        state.profile = null;
        await renderWave();
        void startWave();
      } catch (e) {
        toast(e.message);
        go.disabled = false;
        go.innerHTML = icon('play', 16) + ' Начать волну';
      }
    };
  }
  $('#discovery').oninput = (e) => saveSettings({ discovery: e.target.value / 100 });
  $('#underground').oninput = (e) => saveSettings({ underground: e.target.value / 100 });
  $('#b-go').onclick = startBridge;
  if (empty) {
    $('#queue-title').remove();
    $('#queue').remove();
    $('.tuning').hidden = true;
    return;
  }
  renderQueue();
  if (!state.profile) {
    api(`/api/wave?count=1&tz=${TZ}`).then((d) => { state.profile = d.profile; renderProfileChips(); }).catch(() => {});
  } else renderProfileChips();
}

// Одна короткая строка: что волна о вас думает. Подробности — на странице «Мой вкус».
function renderProfileChips() {
  const line = $('#context-line');
  if (!line || !state.profile) return;
  const p = state.profile;
  const c = p.context;
  const tags = (c && state.settings?.context !== 0 && c.confidence >= 0.3 && c.topTags.length ? c.topTags : p.topTags)
    .slice(0, 3).map(([t]) => '#' + esc(t)).join(' ');
  const when = c && state.settings?.context !== 0 ? `${c.slot[0].toUpperCase()}${c.slot.slice(1)}` : '';
  line.innerHTML = tags
    ? `${when ? `${when} · ` : ''}${tags} · <a href="#/taste">мой вкус</a>`
    : 'Слушайте и оценивайте треки, чтобы настроить волну';
  if (p.modelSamples) line.append(' · Модель обучена на ' + p.modelSamples + ' треках');
}

function renderQueue() {
  const el = $('#queue');
  if (!el) return;
  $('#queue-title').textContent = state.mode === 'bridge'
    ? `Мост #${state.bridge.from} → #${state.bridge.to}` : 'Дальше';
  if (!state.queue.length) {
    el.innerHTML = `<p class="muted">${state.exhausted ? 'Больше подходящих треков нет.' : isWave() || state.refill ? 'Подбираю…' : 'Нажмите «Слушать», и волна подберёт музыку.'}</p>`;
    return;
  }
  renderTrackList(el, state.queue, { mode: state.mode });
}

async function startBridge() {
  const from = $('#b-from').value.trim().replace(/^#/, '');
  const to = $('#b-to').value.trim().replace(/^#/, '');
  const length = Number($('#b-len').value);
  if (!from || !to) return toast('Укажите оба тега');
  try {
    const data = await api(`/api/wave/bridge?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&length=${length}&tz=${TZ}`);
    if (!data.items.length) return toast('Не нашёл треков с такими тегами');
    if (data.path) toast(`Звук: ${data.path.from} → ${data.path.to}`);
    invalidateQueue({ clear: true });
    state.bridge = { from, to, length };
    state.mode = 'bridge';
    state.queue = data.items;
    next();
    renderQueue();
  } catch (e) { toast(e.message); }
}

// ---------- Быстрый поиск ----------
const PREVIEW_SEC = 15;
const preview = { items: [], timer: null, startedAt: 0, item: null };

function stopPreview() {
  clearInterval(preview.timer);
  preview.timer = null;
  if (state.mode === 'preview') {
    flushListen();
    audio.pause();
    state.cur = null;
    state.mode = null;
    renderPlayer();
  }
  document.removeEventListener('keydown', previewKeys);
}

async function renderQuick() {
  if (!requireLogin()) return;
  view.innerHTML = `
    <h1>Быстрый поиск</h1>
    <p class="lead">По ${PREVIEW_SEC} секунд с лучшего момента каждого трека.</p>
    <div class="card quick" id="quick"><p class="muted">Подбираю…</p></div>
    <p class="keys">← не моё · → нравится · пробел — пауза · ↓ слушать целиком</p>
    <p class="keys touch-only">Свайп вправо — нравится, влево — не моё</p>`;
  document.addEventListener('keydown', previewKeys);
  preview.items = [];
  await previewNext();
}

async function previewNext(outcome) {
  clearInterval(preview.timer);
  // итог предыдущего трека
  if (preview.item && outcome) {
    api('/api/events', {
      method: 'POST',
      body: { track_id: preview.item.track.id, type: outcome, position: audio.currentTime, duration: audio.duration },
    }).catch(() => {});
  }
  preview.item = null;
  if (!preview.items.length) {
    const exclude = [...state.seen].slice(-300).join(',');
    const data = await api(`/api/wave?count=10&tz=${TZ}&exclude=${exclude}`).catch((e) => (toast(e.message), { items: [] }));
    data.items.forEach((i) => state.seen.add(i.track.id));
    preview.items = data.items;
  }
  const item = (preview.item = preview.items.shift());
  const box = $('#quick');
  if (!box) return;
  if (!item) {
    box.innerHTML = '<p>Вы прослушали всё, что есть. Загляните позже или <a href="#/upload">загрузите своё</a>.</p>';
    return;
  }
  state.mode = 'preview';
  const t = item.track;
  box.innerHTML = `
    <div class="q-title">${esc(t.title)} ${t.explicit ? '<span class="badge">18+</span>' : ''}</div>
    <div class="q-artist"><a href="#/u/${encodeURIComponent(t.artist.username)}">${esc(t.artist.username)}</a></div>
    <div class="chips">${t.tags.map((g) => `<span class="chip">#${esc(g)}</span>`).join('')}${t.features?.bpm ? `<span class="chip">${t.features.bpm} BPM</span>` : ''}</div>
    <div class="why">${esc(item.reasons[0] ?? '')}</div>
    <div class="q-moment">с ${fmt(t.moment.start)} · ${{ listeners: 'лучший момент определили слушатели', audio: 'лучший момент — по анализу звука', default: 'пока мало данных' }[t.moment.source]}</div>
    <div class="progress"><div id="q-bar"></div></div>
    <div class="q-actions">
      <button data-q="no" title="Не моё (←)">${icon('dislike')}Не моё</button>
      <button data-q="full" title="Слушать целиком (↓)">${icon('headphones')}Целиком</button>
      <button data-q="yes" class="primary" title="Нравится (→)">${icon('heart')}Нравится</button>
    </div>`;
  box.onclick = (e) => {
    const b = e.target.closest('button[data-q]');
    if (b) previewAction(b.dataset.q);
  };
  // Свайпы на телефоне: вправо — нравится, влево — не моё
  let touch = null;
  box.ontouchstart = (e) => { touch = { x: e.touches[0].clientX, y: e.touches[0].clientY }; };
  box.ontouchend = (e) => {
    if (!touch) return;
    const dx = e.changedTouches[0].clientX - touch.x;
    const dy = e.changedTouches[0].clientY - touch.y;
    touch = null;
    if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      previewAction(dx > 0 ? 'yes' : 'no');
    }
  };
  playTrack(item, { startAt: t.moment.start, preview: true });
  clearInterval(preview.timer);
  preview.startedAt = null;
  preview.timer = setInterval(() => {
    if (audio.paused) return;
    if (preview.startedAt == null) preview.startedAt = audio.currentTime;
    const elapsed = audio.currentTime - preview.startedAt;
    const bar = $('#q-bar');
    if (bar) bar.style.width = `${Math.min(100, (elapsed / PREVIEW_SEC) * 100)}%`;
    if (elapsed >= PREVIEW_SEC || audio.ended) previewNext('preview_complete');
  }, 200);
}

async function previewAction(act) {
  const item = preview.item;
  if (!item) return;
  if (act === 'no') previewNext('preview_skip');
  else if (act === 'yes') {
    await react(item.track, 1);
    toast('Добавлено в «Мне нравится»');
    previewNext('preview_complete');
  } else if (act === 'full') {
    clearInterval(preview.timer);
    document.removeEventListener('keydown', previewKeys);
    state.cur.preview = false; // дальше это обычное прослушивание
    invalidateQueue({ clear: true });
    state.mode = 'wave';
    state.queue = preview.items;
    preview.item = null;
    location.hash = '#/wave';
  }
}

function previewKeys(e) {
  if (e.target.matches('input, textarea')) return;
  const map = { ArrowLeft: 'no', ArrowRight: 'yes', ArrowDown: 'full' };
  if (map[e.key]) { e.preventDefault(); previewAction(map[e.key]); }
  if (e.key === ' ') { e.preventDefault(); togglePlayback(); }
}

// ---------- Мой вкус ----------
async function renderTaste() {
  if (!requireLogin()) return;
  const { profile, overrides, settings } = await api(`/api/taste?tz=${TZ}`);
  const actLabel = { forget: 'забыт', boost: 'больше', block: 'скрыт' };
  const pct = Math.round(profile.confidence * 100);
  view.innerHTML = `
    <h1>Мой вкус</h1>
    <p class="lead">Всё, что волна знает о вас. Скрытых данных нет — всё можно поправить.</p>

    <div class="card prefs">
      <div>Волна знает вас на <b>${pct}%</b></div>
      <div class="progress"><div style="width:${pct}%"></div></div>
      <label class="switch" title="Прослушивания не влияют на волну — если включает гость или ребёнок">
        <input type="checkbox" id="t-private" ${settings.private_mode ? 'checked' : ''}><span>Не запоминать прослушивания</span></label>
      <label class="switch" title="Утром, ночью и в выходные вкус разный">
        <input type="checkbox" id="t-context" ${settings.context !== 0 ? 'checked' : ''}><span>Учитывать время суток</span></label>
      <label class="switch"><input type="checkbox" id="t-explicit" ${settings.hide_explicit ? 'checked' : ''}><span>Скрывать 18+</span></label>
    </div>

    ${profile.sound ? `<h2>Ваш звук</h2>
    <div class="card sound-card">
      <div class="big-sound">${esc(profile.sound.text)}</div>
      <div class="sound-meters">
        ${[['energy', 'Энергия'], ['percussive', 'Ударность'], ['brightness', 'Яркость'], ['dynamics', 'Динамика']].map(([k, label]) => `
          <div class="taste-tag"><span>${label}</span><div class="meter"><div class="pos" style="width:${Math.round(profile.sound[k] * 100)}%"></div></div><span class="muted">${Math.round(profile.sound[k] * 100)}%</span></div>`).join('')}
      </div>
    </div>` : ''}

    <h2>По времени суток ${settings.context === 0 ? '<span class="muted">· выключено</span>' : ''}</h2>
    <div class="slots">
      ${profile.bySlot.map((sl) => `
        <div class="slot card ${sl.hour === Math.floor(localHourNow() / 6) * 6 + 3 && sl.weekend === isWeekendNow() ? 'now' : ''}">
          <div class="slot-title">${{ 3: 'Ночь', 9: 'Утро', 15: 'День', 21: 'Вечер' }[sl.hour]} <span class="muted">· ${sl.weekend ? 'выходные' : 'будни'}</span></div>
          ${sl.confidence < 0.2 || !sl.topTags.length
            ? '<div class="muted">мало данных</div>'
            : `<div class="chips">${sl.topTags.map(([t]) => `<span class="chip pos">#${esc(t)}</span>`).join('')}</div>
               ${sl.sound ? `<div class="muted slot-sound">${esc(sl.sound)}</div>` : ''}`}
        </div>`).join('')}
    </div>

    <h2>Что вам нравится</h2>
    <div class="taste-tags">${profile.topTags.map(([t, v]) => tasteTag(t, v)).join('') || '<p class="muted">Пока пусто.</p>'}</div>

    <h2>Чего вы избегаете</h2>
    <div class="taste-tags">${profile.avoidTags.map(([t, v]) => tasteTag(t, v)).join('') || '<p class="muted">Ничего.</p>'}</div>

    <h2>Ручные правки</h2>
    <div class="card">
      <div class="row">
        <input type="text" id="t-tag" placeholder="тег, напр. jazz">
        <button data-add="boost">Хочу больше</button>
        <button data-add="block">Не предлагать</button>
      </div>
      <div class="chips" style="margin-top:12px">
        ${overrides.map((o) => `<span class="chip ${o.action === 'block' ? 'neg' : 'pos'}">#${esc(o.tag)} — ${actLabel[o.action]}
          <a href="#" data-undo="${esc(o.tag)}" title="Отменить">${icon('x', 14)}</a></span>`).join('') || '<span class="muted">Нет правок.</span>'}
      </div>
    </div>

    <h2>Сильнее всего повлияло</h2>
    <p class="muted">«Забыть» — волна перестанет на это опираться, лайк останется.</p>
    <div class="tracks infl">
      ${profile.influences.map((i) => `
        <div class="track">
          <span class="chip ${i.weight > 0 ? 'pos' : 'neg'}">${i.weight > 0 ? '+' : ''}${i.weight}</span>
          <div class="meta"><div class="title">${esc(i.track.title)}</div><div class="sub">${esc(i.track.artist.username)}</div></div>
          <div class="actions"><button class="ghost" data-forget="${i.track_id}">Забыть</button></div>
        </div>`).join('') || '<p class="muted">Пока ничего.</p>'}
    </div>`;

  const setTag = async (tag, action) => {
    await api('/api/taste/tags', { method: 'PUT', body: { tag, action } }).catch((e) => toast(e.message));
    if (isWave()) { invalidateQueue({ clear: true }); void refillWave(); }
    state.profile = null;
    renderTaste();
  };
  view.onclick = async (e) => {
    const el = e.target.closest('[data-tag-act], [data-add], [data-undo], [data-forget]');
    if (!el) return;
    e.preventDefault();
    if (el.dataset.tagAct) setTag(el.dataset.tag, el.dataset.tagAct);
    else if (el.dataset.add) {
      const tag = $('#t-tag').value.trim();
      if (tag) setTag(tag, el.dataset.add);
    } else if (el.dataset.undo) setTag(el.dataset.undo, null);
    else if (el.dataset.forget) {
      await api(`/api/taste/tracks/${el.dataset.forget}`, { method: 'DELETE' });
      toast('Забыто: волна больше на него не опирается, лайк остался');
      state.profile = null;
      renderTaste();
    }
  };
  const setting = (id, key, on, off) => {
    $(id).onchange = async (e) => {
      const v = e.target.checked ? 1 : 0;
      await api('/api/wave/settings', { method: 'PUT', body: { [key]: Boolean(v) } }).catch((er) => toast(er.message));
      if (state.settings) state.settings[key] = v;
      if (key !== 'private_mode' && isWave()) { invalidateQueue({ clear: true }); void refillWave(); }
      state.profile = null;
      toast(v ? on : off);
    };
  };
  setting('#t-private', 'private_mode', 'Режим «не запоминать» включён', 'Волна снова учится');
  setting('#t-context', 'context', 'Волна учитывает время суток', 'Время суток не учитывается');
  setting('#t-explicit', 'hide_explicit', 'Треки 18+ скрыты', 'Треки 18+ снова показываются');
}

const localHourNow = () => new Date().getHours();
const isWeekendNow = () => [0, 6].includes(new Date().getDay());

function tasteTag(tag, v) {
  return `
    <div class="taste-tag">
      <a href="#/tag/${encodeURIComponent(tag)}">#${esc(tag)}</a>
      <div class="meter"><div class="${v >= 0 ? 'pos' : 'neg'}" style="width:${Math.round(Math.abs(v) * 100)}%"></div></div>
      <span class="ops">
        <button data-tag="${esc(tag)}" data-tag-act="boost" title="Хочу больше">${icon('plus', 16)}</button>
        <button data-tag="${esc(tag)}" data-tag-act="forget" title="Забыть — не учитывать в волне">${icon('rotate', 16)}</button>
        <button data-tag="${esc(tag)}" data-tag-act="block" title="Не предлагать вообще">${icon('ban', 16)}</button>
      </span>
    </div>`;
}

// ---------- Профиль артиста ----------
async function renderProfile(name) {
  const { user, tracks } = await api(`/api/users/${encodeURIComponent(name)}`);
  const isMe = state.me?.id === user.id;
  view.innerHTML = `
    <h1>${esc(user.username)}</h1>
    <p class="lead">${user.followers} подписчиков · ${tracks.length} треков${user.bio ? ` · ${esc(user.bio)}` : ''}</p>
    ${!isMe && state.me ? `<button id="follow" class="${user.following ? '' : 'primary'}">${user.following ? 'Вы подписаны' : 'Подписаться'}</button>` : ''}
    <h2>Треки</h2><div id="list"></div>`;
  renderTrackList($('#list'), tracks.map((track) => ({ track })));
  $('#follow')?.addEventListener('click', async () => {
    await api(`/api/users/${encodeURIComponent(name)}/follow`, { method: 'POST', body: { follow: !user.following } });
    renderProfile(name);
  });
}

// ---------- Загрузка ----------
/**
 * Анализ звука прямо в браузере: длительность и «энергетический пик» —
 * место, где громкость резко растёт (обычно дроп или припев).
 * Это стартовая догадка, пока слушатели не покажут настоящий лучший момент.
 */
async function analyzeAudio(file) {
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new Ctx(1, 44100, 44100);
  const buf = await ctx.decodeAudioData(await file.arrayBuffer());
  const data = buf.getChannelData(0);
  const hop = Math.floor(buf.sampleRate / 2); // окна по 0.5 с
  const rms = [];
  for (let i = 0; i + hop <= data.length; i += hop) {
    let s = 0;
    for (let j = i; j < i + hop; j += 4) s += data[j] * data[j];
    rms.push(Math.sqrt(s / (hop / 4)));
  }
  const features = extractFeatures(data, buf.sampleRate);
  const W = 12; // 6 секунд
  let best = 0;
  let bestScore = -Infinity;
  for (let i = W; i < rms.length - W; i++) {
    let before = 0;
    let after = 0;
    for (let k = 1; k <= W; k++) { before += rms[i - k]; after += rms[i + k - 1]; }
    const score = after + Math.max(0, after - before) * 1.5;
    if (score > bestScore) [bestScore, best] = [score, i];
  }
  return { duration: buf.duration, peak: rms.length > 2 * W ? best / 2 : null, features };
}

function renderUpload() {
  if (!requireLogin()) return;
  view.innerHTML = `
    <h1>Добавить музыку</h1>
    <p class="lead">Трек будет доступен всем на этом сервере. Загружайте только музыку, которой вправе делиться.</p>
    <form class="form card" id="up">
      <label>Выберите один или несколько аудиофайлов до 100 МБ каждый<input type="file" name="file" accept="audio/*" multiple required></label>
      <label>Название<input type="text" name="title" maxlength="200" required></label>
      <label>Теги — через запятую или пробел (жанр, настроение, темп)<input type="text" name="tags" placeholder="lofi, ночь, chill"></label>
      <label>Описание<textarea name="description" rows="3" maxlength="5000"></textarea></label>
      <label class="switch"><input type="checkbox" name="explicit"><span>Отметка 18+ — слушатели сами решают, скрывать ли такое</span></label>
      <div class="progress"><div id="up-bar"></div></div>
      <div class="muted" id="up-status"></div>
      <button class="primary">Добавить</button>
    </form>`;
  const form = $('#up');
  const title = file => file.name.replace(/\.[^.]+$/, '').slice(0, 200);
  const status = $('#up-status');
  const bar = $('#up-bar');
  form.file.onchange = () => {
    const files = form.file.files;
    form.title.disabled = files.length > 1;
    form.title.value = files.length === 1 ? title(files[0]) : '';
    form.title.placeholder = files.length > 1 ? 'По имени каждого файла' : '';
    status.textContent = '';
    bar.style.width = '0%';
  };
  form.onsubmit = async e => {
    e.preventDefault();
    const files = [...form.file.files];
    const user = state.me;
    if (!files.length || form.file.disabled) return;
    const common = { tags: form.tags.value, description: form.description.value, explicit: form.explicit.checked ? '1' : '0' };
    const custom = form.title.value;
    for (const field of form.elements) field.disabled = true;
    const errors = [];
    for (const [i, file] of files.entries()) {
      if (!form.isConnected || state.me !== user) return;
      status.textContent = `${i + 1} из ${files.length} · ${file.name}`;
      try {
        if (file.size > 100 * 1024 * 1024) throw new Error('Больше 100 МБ');
        const info = await analyzeAudio(file).catch(() => null);
        if (!form.isConnected || state.me !== user) return;
        const params = new URLSearchParams({ ...common, title: files.length === 1 ? custom : title(file) });
        if (info?.duration) params.set('duration', info.duration.toFixed(2));
        if (info?.peak != null) params.set('peak', info.peak.toFixed(1));
        if (info?.features) params.set('features', JSON.stringify(info.features));
        const response = await fetch('/api/tracks?' + params, {
          method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file,
        });
        if (!response.ok) throw new Error((await response.json()).error || 'Ошибка загрузки');
      } catch (error) { errors.push(file.name + ' — ' + error.message); }
      bar.style.width = (i + 1) / files.length * 100 + '%';
    }
    if (!form.isConnected || state.me !== user) return;
    state.profile = null;
    if (errors.length) {
      for (const field of form.elements) field.disabled = false;
      form.reset();
      status.textContent = `Добавлено ${files.length - errors.length} из ${files.length}. ${errors.join(' · ')}`;
      return;
    }
    toast('Добавлено треков · ' + files.length);
    location.hash = '#/u/' + encodeURIComponent(user.username);
  };
}

// ---------- Вход ----------
function renderLogin() {
  view.innerHTML = `
    <div class="auth">
    <h1>Вход в NEYAMI</h1>
    <p class="lead">Профиль хранит ваши лайки, волну и настройки на этом сервере. SoundCloud подключается отдельно, по ссылке на профиль.</p>
    ${localAvailable ? `<div class="card local-entry"><div><b>Это ваш компьютер</b><p class="muted">Можно слушать сразу, без имени и пароля.</p></div>
      <button class="primary" id="local-go">Продолжить без пароля</button></div><p class="muted or">или войдите в другой профиль</p>` : ''}
    <form class="form card" id="auth">
      <label>Имя<input type="text" name="username" autocomplete="username" required maxlength="32" placeholder="От 3 символов"></label>
      <label>Пароль<input type="password" name="password" autocomplete="current-password" required minlength="8" placeholder="Минимум 8 символов"></label>
      <div class="row">
        <button class="primary" data-mode="login">Войти</button>
        <button data-mode="register">Создать аккаунт</button>
      </div>
      <div role="alert" id="auth-err"></div>
    </form>
    </div>`;
  if ($('#local-go')) $('#local-go').onclick = async () => {
    try {
      await enterLocal();
      location.replace(returnRoute || '#/wave');
      returnRoute = null;
    } catch (err) { $('#auth-err').textContent = err.message; }
  };
  $('#auth').onsubmit = async (e) => {
    e.preventDefault();
    const mode = e.submitter?.dataset.mode ?? 'login';
    const form = e.target;
    const errBox = form.querySelector('#auth-err');
    if (form.dataset.busy) return;
    form.dataset.busy = '1';
    for (const button of form.querySelectorAll('button')) button.disabled = true;
    errBox.textContent = '';
    try {
      const { user } = await api(`/api/${mode}`, {
        method: 'POST', body: { username: e.target.username.value, password: e.target.password.value },
      });
      if ((await api('/api/me')).user?.id !== user.id) throw new Error('Сессия не сохранилась. Разрешите cookies для этого адреса.');
      state.me = user;
      state.settings = null;
      try { localStorage.removeItem('neyami.manual'); } catch { /* private browser */ }
      renderAccount();
      location.replace(returnRoute || '#/wave');
      returnRoute = null;
    } catch (err) { errBox.textContent = err.message; }
    finally {
      delete form.dataset.busy;
      for (const button of form.querySelectorAll('button')) button.disabled = false;
    }
  };
}

function renderAccount() {
  const el = $('#account');
  if (!state.me) {
    el.innerHTML = '<a href="#/login"><button class="primary">Войти</button></a>';
    return;
  }
  el.innerHTML = `<a class="who" href="#/u/${encodeURIComponent(state.me.username)}" title="Мой профиль">
      <span class="avatar">${esc(state.me.username.slice(0, 1).toUpperCase())}</span><span>${esc(state.me.username)}</span></a>
    <button id="logout" class="icon-btn" title="Выйти">${icon('logout')}</button>`;
  $('#logout').onclick = async () => {
    invalidateQueue({ clear: true });
    leaveCurrent(); // сначала отправляем итог прослушивания, пока сессия ещё жива
    audio.pause();
    try { await api('/api/logout', { method: 'POST' }); }
    catch { toast('Нет связи. Выход не завершён.'); return; }
    try { localStorage.setItem('neyami.manual', '1'); } catch { /* private browser */ } // после выхода — экран входа
    trail.length = 0;
    lastPage = null;
    clearTimeout(settingsTimer);
    pendingSettings = {};
    returnRoute = null;
    Object.assign(state, { me: null, cur: null, queue: [], mode: null, settings: null, profile: null });
    renderPlayer();
    renderAccount();
    if (location.hash === '#/wave') void router();
    else location.hash = '#/wave';
  };
}

function goSearch(text) {
  const q = String(text ?? '').trim();
  if (!q) return;
  const link = scLink(q);
  const target = link ? '#/open/' + encodeURIComponent(link)
    : q.startsWith('#') ? `#/tag/${encodeURIComponent(q.slice(1))}` : `#/search/${encodeURIComponent(q)}`;
  if (location.hash === target) void router();
  else location.hash = target;
}
$('#search').onsubmit = (e) => {
  e.preventDefault();
  goSearch(e.target.q.value);
  if (scLink(e.target.q.value)) e.target.reset(); // ссылку после открытия убираем, запрос оставляем
  e.target.q.blur();
};

/** На своём компьютере — сразу в свой профиль, без регистрации. */
async function enterLocal() {
  const { user } = await api('/api/local-session', { method: 'POST' });
  try { localStorage.removeItem('neyami.manual'); } catch { /* private browser */ }
  state.me = user;
  state.settings = null;
  renderAccount();
  return user;
}

// Отправить остаток данных, если вкладку закрывают
addEventListener('pagehide', () => {
  const c = state.cur;
  if (!c || !state.me) return;
  closeSegment();
  if (c.segments.length && audio.duration > 0) {
    navigator.sendBeacon(`/api/tracks/${c.track.id}/listen`,
      new Blob([JSON.stringify({ duration: audio.duration, segments: c.segments, seeks: c.seeks })], { type: 'application/json' }));
  }
});

window.addEventListener('hashchange', router);
// Офлайн-оболочка и установка как приложения (работает на https и на localhost)
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js', { type: 'module' }).catch(() => {});
}

// Запуск. Если сервер недоступен (компьютер выключен, другой Wi-Fi) — не делаем вид,
// что человек вышел из аккаунта, а честно говорим, что нет связи, и переподключаемся.
let booted = false;
let retryTimer = null;
async function boot() {
  clearTimeout(retryTimer);
  try {
    const { user, local } = await api('/api/me');
    state.me = user ?? null;
    localAvailable = Boolean(local);
    let manual = false;
    try { manual = localStorage.getItem('neyami.manual') === '1'; } catch { /* private browser */ }
    if (!state.me && localAvailable && !manual) await enterLocal().catch(() => {});
  } catch {
    $('#offline').classList.remove('hidden');
    if (!booted) {
      booted = true;
      renderAccount();
      if (location.hash === '#/saved') void renderSaved();
      else location.hash = '#/saved';
    }
    retryTimer = setTimeout(boot, 5000);
    return;
  }
  $('#offline').classList.add('hidden');
  booted = true;
  renderAccount();
  router();
}
window.addEventListener('online', boot);
hydrateIcons();
if (offlineReady) await savedTracks().catch(() => {});
boot();
