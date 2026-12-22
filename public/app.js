// NEYAMI — клиент. Hash-роутинг и два локальных медиаканала для перехода.
import { extractFeatures } from './audio-features.js';
import { scLink } from './cloud.js';
import { saved, savedTracks, toggleSaved, stream } from './offline.js';
import { transitions, DEFAULT_TRANSITION, remainingFade, rampGains, planMix, canControlDeckVolume } from './crossfade.js';
import { icon, hydrateIcons } from './icons.js';
import { createEq, PRESETS, BAND_LABELS, MAX_DB, normalizeGains, presetOf, isFlat } from './eq.js';
import { askText, confirmBox, choose, showKeys, openMenu, popover, busyWithUi } from './ui.js';
import { SESSION_KEY, packSession, parseSession, fillSession, sessionIds } from './session.js';

// Часовой пояс — для «волны по контексту» (утро/вечер/выходные считаются по местному времени)
const TZ = new Date().getTimezoneOffset();

const $ = (sel, el = document) => el.querySelector(sel);
const view = $('#view');
let audio = $('#audio');
let spare = $('#audio-next');
const decks = [audio, spare];
const smoothSupported = canControlDeckVolume(spare);
// Громкость: ползунок в плеере. Переходы двигают громкость дек, поэтому она всегда умножается на выбранную.
let userVolume = 1;
try {
  const v = Number(localStorage.getItem('neyami.volume'));
  if (localStorage.getItem('neyami.volume') !== null && Number.isFinite(v)) userVolume = Math.min(1, Math.max(0, v));
} catch { /* private browser */ }
let muted = false;
let sleepGain = 1; // таймер сна уводит звук в тишину, не трогая выбранную громкость
const deckGain = new WeakMap();
function setGain(deck, g) {
  deckGain.set(deck, g);
  try { deck.volume = Math.min(1, Math.max(0, g * (muted ? 0 : userVolume) * sleepGain)); } catch { /* iPhone */ }
}
function applyGains() {
  for (const el of document.querySelectorAll('audio')) if (deckGain.has(el)) setGain(el, deckGain.get(el));
  for (const el of [audio, spare]) if (!deckGain.has(el)) setGain(el, 1);
}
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
    lostConnection();
    throw new Error('Нет связи с сервером NEYAMI — проверьте, что он запущен и вы в той же сети');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Ошибка ${res.status}`);
    err.status = res.status;
    throw err;
  }
  rememberReactions(data);
  return data;
}

// Оценки треков — одни на всех: плеер, очередь и любые списки показывают одно и то же
const reactions = new Map();
const reactionOf = (t) => reactions.get(t.id) ?? t.my_reaction ?? 0;
function rememberReactions(data) {
  const note = (t) => { if (t?.id && typeof t.my_reaction === 'number') reactions.set(t.id, t.my_reaction); };
  note(data.track);
  if (Array.isArray(data.tracks)) data.tracks.forEach(note);
  if (Array.isArray(data.items)) data.items.forEach((i) => note(i.track));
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
  history: [],        // сыгранные треки для кнопки «Назад» в плеере
};
const onWavePage = () => (location.hash || '#/wave').startsWith('#/wave');

// ============================================================
// Плеер + трекинг прослушивания (для волны и автодропа)
// ============================================================

/*
 * cur = {
 *   track, reasons, preview,
 *   segments: [[from,to]], segStart, lastT, seeks: [t],
 *   outcomeSent, programmaticSeek,
 *   parked: секунда, с которой продолжить, пока звук ещё не загружен (после перезапуска), иначе null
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

// Где мы в треке — и пока звук играет, и пока он только ждёт кнопку «Играть»
const position = () => state.cur?.parked ?? audio.currentTime;
const length = () => (audio.duration > 0 && state.cur?.parked == null ? audio.duration : state.cur?.track.duration || 0);
function seekTo(sec, { programmatic = false } = {}) {
  const c = state.cur;
  if (!c || !Number.isFinite(sec)) return;
  const target = Math.max(0, length() ? Math.min(sec, length() - 0.5) : sec);
  if (c.parked != null) {
    c.parked = target;
    updateProgress();
    return;
  }
  if (programmatic) c.programmaticSeek = true;
  audio.currentTime = target;
}

/**
 * Уход с текущего трека: фиксирует итог (дослушал / пропустил) и отправляет тепловую карту.
 * neutral — человек сам включил другое (трек из списка, «Открытия»): это не «не понравилось».
 */
function leaveCurrent({ neutral = false } = {}) {
  const c = state.cur;
  if (!c) return { early: false };
  let early = false;
  if (neutral && !c.outcomeSent && audio.duration > 0 && audio.currentTime / audio.duration < 0.8) c.outcomeSent = true;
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

function selectCurrent(item, { startAt = 0, preview = false, uninterrupted = false, back = false } = {}) {
  const prev = state.cur;
  if (prev && !back && !prev.preview && !preview && prev.track.id !== item.track.id) {
    state.history.push({ track: prev.track, reasons: prev.reasons });
    if (state.history.length > 100) state.history.shift();
  }
  const cur = (state.cur = {
    track: item.track, reasons: item.reasons ?? [], preview,
    segments: [], seeks: [], segStart: null, lastT: startAt,
    playSent: false, outcomeSent: false, programmaticSeek: startAt > 0, segSuggested: startAt > 0, parked: null,
  });
  if (isWave()) state.seen.add(item.track.id); // считаем назначенные к воспроизведению, не предзагрузки
  renderPlayer();
  syncRows();
  updateMediaSession(item.track);
  loadHeat(item.track);
  saveSession();
  if (uninterrupted) {
    cur.segStart = cur.lastT = audio.currentTime;
    announcePlay();
    setToggle(!audio.paused);
    updateProgress();
  }
  return cur;
}
function playTrack(item, { startAt = 0, preview = false, neutral = false, back = false } = {}) {
  $('#view audio')?.pause();
  if (!detachFade()) cancelMix();
  leaveCurrent({ neutral: neutral || (preview && !state.cur?.preview) });
  unlocking = false;
  letGo(preview ? 0.5 : 1.2);
  if (![...tails].some((t) => t.incoming === audio)) setGain(audio, 1);
  const cur = selectCurrent(item, { startAt, preview, back });
  const deck = audio;
  const initialDuration = item.track.duration || 0;
  $('#p-time').textContent = fmt(startAt);
  $('#p-dur').textContent = fmt(initialDuration);
  if (!seekDragging) $('#p-seek').value = initialDuration > 0 ? Math.round((startAt / initialDuration) * 1000) : 0;
  delete deck.dataset.trim;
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
  delete deck.dataset.trim;
  deck.pause();
  setGain(deck, 1);
  deck.removeAttribute('src');
  deck.load();
}
function cancelMix() {
  const cancelled = fade;
  if (cancelled?.timer) clearInterval(cancelled.timer);
  fade = null;
  prepareGeneration++;
  // пока прежний трек ещё затихает после «Дальше», громкость нового ведёт он — не трогаем
  if (![...tails].some((t) => t.incoming === audio)) setGain(audio, 1);
  if (readyNext || cancelled) releaseIdle(spare);
  readyNext = null;
  if (cancelled?.started && cancelled.old === state.cur && !audio.paused && !audio.seeking && !audio.ended) {
    state.cur.segStart = state.cur.lastT = audio.currentTime;
  }
}
let repeatOne = false; // повтор текущего трека
const sleep = { until: 0, atEnd: false, ticker: null, fading: null }; // таймер сна
function canMixNow() {
  return smoothSupported && transitions[transition].seconds > 0 && state.cur && !state.cur.preview && !unlocking;
}
function prepareMix() {
  const item = state.queue[0];
  if (!canMixNow() || state.cur.parked != null || fade || !item || item.track.id === state.cur.track.id || item.track.id === failedPreload) return;
  if (readyNext === item) return;
  if (readyNext) cancelMix();
  readyNext = item;
  delete spare.dataset.trim;
  spare.preload = 'auto';
  spare.src = stream(item.track);
}
/** Пропустить тишину в начале. Метка нужна, чтобы плеер не принял это за перемотку слушателя. */
function trimStart(deck, sec) {
  if (!(sec > 0) || deck.currentTime >= sec) return;
  deck.dataset.trim = '1';
  deck.currentTime = sec;
}
function tickMix() {
  if (!canMixNow() || fade || audio.paused) return;
  prepareMix();
  if (repeatOne || sleep.atEnd) return; // трек доиграет сам: дальше повтор или тишина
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
  setGain(incoming, 0);
  trimStart(incoming, plan.startAt);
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
      setGain(outgoing, gains.outgoing);
      setGain(incoming, gains.incoming);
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
/** Входящий трек становится текущим. quick — «Дальше» нажали прямо во время сведения: заканчиваем его за секунду. */
function finishMix(f, { quick = false } = {}) {
  if (fade !== f || !f.started || f.old !== state.cur || state.queue[0] !== f.next || f.incoming.paused) return false;
  clearInterval(f.timer);
  fade = null;
  readyNext = null;
  // трек доигран до конца звука — для волны это «дослушал», а не пропуск
  if (!f.old.outcomeSent && !f.old.preview && f.old.playSent) sendEvent('complete');
  f.old.outcomeSent = true;
  flushListen();
  audio = f.incoming;
  if (quick) {
    spare = freshDeck(f.outgoing);
    fadeTail(f.outgoing, { seconds: 0.9, incoming: audio }).start();
  } else {
    spare = f.outgoing;
    releaseIdle(spare);
    setGain(audio, 1);
  }
  state.queue.shift();
  selectCurrent(f.next, { uninterrupted: true });
  queueAfterStart();
  scheduleAnalysis(f.next.track, 4000);
  return true;
}
// ---------- «Дальше» с середины трека: тоже плавно ----------
// Следующий трек (он уже заранее загружен) сразу становится текущим, а прежний
// затихает на отдельной дорожке. Длина — половина выбранного перехода, от 1,5 до 4 с:
// человек хочет дальше, долго ждать не нужно.
const tails = new Set();
function retireTail(t) {
  clearInterval(t.timer);
  if (!tails.delete(t)) return;
  if (audio === t.incoming) setGain(t.incoming, 1);
  t.el.pause();
  t.el.removeAttribute('src');
  t.el.load();
  eq.remove(t.el);
  t.el.remove();
}
function stopTails() { for (const t of [...tails]) retireTail(t); }
/** Чистая дорожка взамен той, что ещё затихает. */
function freshDeck(after) {
  const deck = document.createElement('audio');
  deck.preload = 'none';
  after.after(deck);
  bindDeck(deck);
  setGain(deck, 1); // иначе новая дорожка звучала бы на полной громкости, мимо ползунка
  return deck;
}
/** Уводит дорожку в тишину и убирает её; incoming, если задан, за то же время набирает громкость. Запуск — start(). */
function fadeTail(el, { seconds, incoming = null, equalPower = true }) {
  el.dataset.tail = '1';
  const from = deckGain.get(el) ?? 1;
  const base = incoming ? deckGain.get(incoming) ?? 0 : 0;
  const tail = { el, incoming, timer: null };
  tail.start = () => {
    if (!tails.has(tail) || tail.timer) return;
    const t0 = performance.now();
    const step = () => {
      const progress = (performance.now() - t0) / (seconds * 1000);
      const gains = rampGains(progress, equalPower);
      setGain(el, from * gains.outgoing);
      if (incoming && audio === incoming) setGain(incoming, base + (1 - base) * gains.incoming);
      if (progress >= 1) retireTail(tail);
    };
    tail.timer = setInterval(step, 35);
    step();
  };
  tails.add(tail);
  return tail;
}
/** Человек включил другое: прежний трек не обрывается на полуслове, а быстро затихает, пока грузится новый. */
function letGo(seconds) {
  if (!smoothSupported || transitions[transition].seconds === 0 || !state.cur || audio.paused || audio.ended || audio.readyState < 2) return;
  const outgoing = audio;
  audio = spare;
  spare = freshDeck(outgoing);
  fadeTail(outgoing, { seconds }).start();
}
/** Посреди сведения включили другое: вступавший трек тихо уходит, а прежний затихнет с той громкости, что есть. */
function detachFade() {
  const f = fade;
  if (!f?.started) return false;
  clearInterval(f.timer);
  fade = null;
  readyNext = null;
  prepareGeneration++;
  spare = freshDeck(f.incoming);
  fadeTail(f.incoming, { seconds: 0.9 }).start();
  return true;
}
/** «Дальше» без паузы. refresh — дизлайк: остаток очереди волна подберёт заново. */
function skipSmoothly({ refresh = false } = {}) {
  const item = state.queue[0];
  if (fade && !fade.started) fade = null; // сведение ещё не началось — начинаем его сами, прямо сейчас
  if (state.moving || fade || !canMixNow() || audio.paused || audio.seeking || audio.ended) return false;
  if (!item || readyNext !== item || spare.readyState < 2 || item.track.id === state.cur.track.id) return false;
  const preset = transitions[transition];
  const seconds = Math.min(4, Math.max(1.5, preset.seconds / 2));
  const outgoing = audio, incoming = spare;
  const plan = planMix(state.cur.track, item.track, preset, outgoing.duration, incoming.duration);
  const { early } = leaveCurrent();
  readyNext = null;
  state.queue.shift();
  // пропуск в самом начале — волна пересобирает очередь, как и при обычном «Дальше»
  if ((state.mode === 'wave' && early) || (refresh && isWave())) invalidateQueue({ clear: true, keepReturned: true });
  audio = incoming;
  spare = freshDeck(outgoing);
  setGain(incoming, 0);
  trimStart(incoming, plan.startAt);
  const tail = fadeTail(outgoing, { seconds, incoming, equalPower: preset.equalPower });
  selectCurrent(item);
  setLoading(true);
  incoming.play().then(tail.start).catch(() => {
    retireTail(tail);
    if (audio === incoming && state.cur?.track === item.track) { setLoading(false); setToggle(false); }
  });
  queueAfterStart();
  scheduleAnalysis(item.track, 4000);
  return true;
}
/**
 * Предыдущий трек. Если текущий играет дольше 3 секунд — сначала в его начало, как в обычных плеерах.
 * Текущий трек возвращается в начало очереди, так что «Дальше» снова приведёт к нему.
 */
function previous() {
  const c = state.cur;
  if (!c || state.mode === 'preview' || state.moving) return;
  if (position() > 3 || !state.history.length) {
    if (c.parked == null) cancelMix();
    return seekTo(0, { programmatic: true });
  }
  const item = state.history.pop();
  state.queue.unshift({ track: c.track, reasons: c.reasons, returned: true });
  playTrack(item, { neutral: true, back: true });
  queueAfterStart();
}
function skip() {
  if (state.mode === 'preview') return previewAction('no');
  return (fade?.started && finishMix(fade, { quick: true })) || skipSmoothly() || next();
}

/**
 * Трек в плеере на паузе: звук загрузится по кнопке «Играть».
 * Так возвращается то, что играло до перезапуска или до «Открытий», — само ничего не включается.
 */
function park(item, sec = 0) {
  cancelMix();
  stopTails();
  releaseIdle(audio);
  selectCurrent(item, { back: true }).parked = Math.max(0, sec);
  setLoading(false);
  setToggle(false);
  updateProgress();
}

// ---------- Что играло: переживает закрытие вкладки и приложения ----------
let sessionTimer = null;
function writeSession() {
  clearTimeout(sessionTimer);
  sessionTimer = null;
  if (!state.me || state.mode === 'preview' || restoring) return;
  try {
    const packed = packSession({ user: state.me.id, mode: state.mode, bridge: state.bridge, current: state.cur, position: position(),
      queue: state.queue, history: state.history });
    if (packed) localStorage.setItem(SESSION_KEY, packed);
  } catch { /* private browser */ }
}
function saveSession() { sessionTimer ??= setTimeout(writeSession, 400); }
let restoring = false;
async function restoreSession() {
  let saved = null;
  try { saved = parseSession(localStorage.getItem(SESSION_KEY), state.me?.id); } catch { /* private browser */ }
  if (!saved || state.cur) return;
  restoring = true;
  try {
    const { tracks } = await api('/api/tracks?ids=' + sessionIds(saved).join(','));
    const { current, position: sec, queue, history } = fillSession(saved, tracks);
    if (!current || state.cur) return;
    Object.assign(state, { mode: saved.mode, bridge: saved.bridge, queue, history });
    for (const i of [...history, current]) state.seen.add(i.track.id);
    park(current, sec);
    prefetch(current.track);
  } catch { /* начнём с чистого листа */ }
  finally { restoring = false; }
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
for (const ev of ['touchend', 'click', 'keydown']) {
  document.addEventListener(ev, unlockAudio, { capture: true });
  document.addEventListener(ev, () => eq.resume(), { capture: true });
}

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
    play: () => { if (audio.paused) togglePlayback(); },
    pause: () => audio.pause(),
    nexttrack: skip,
    previoustrack: previous,
    seekto: (d) => seekTo(d.seekTime),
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

// Эквалайзер: на iPhone громкостью дек управлять нельзя, там его нет
const eq = createEq();
decks.forEach(bindDeck);
function bindDeck(deck) {
  if (smoothSupported) eq.add(deck);
  deck.addEventListener('waiting', () => { if (deck === audio && !unlocking) setLoading(true); });
  deck.addEventListener('playing', () => {
    eq.resume();
    if (deck !== audio || unlocking) return;
    setLoading(false);
    failures = 0;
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
    stopTails();
    setToggle(false);
    saveSession();
    $('.wave-btn')?.classList.remove('playing');
  });
  deck.addEventListener('error', () => {
    if (deck.dataset.tail) return;
    if (deck !== audio && (readyNext || fade)) {
      // Помечаем неудачный preload: попытка обычного проигрывания остаётся на конце трека.
      if (readyNext) failedPreload = readyNext.track.id;
      cancelMix();
      setMixStatus(false);
    } else if (deck === audio && state.cur && !unlocking) {
      cancelMix();
      setLoading(false);
      const c = state.cur;
      c.outcomeSent = true; // сетевую ошибку не учим как dislike
      setToggle(false);
      // запоминаем, где музыка сломалась: туда и вернёмся, если дело в связи
      if (!failures && !c.preview) {
        failedAt = { item: { track: c.track, reasons: c.reasons }, sec: c.lastT, mode: state.mode, queue: [...state.queue], history: [...state.history] };
      }
      const cutOff = !navigator.onLine || deck.error?.code === 2; // MEDIA_ERR_NETWORK: поток оборвался
      // Три ошибки подряд — дело не в треках, а в связи. Останавливаемся, а не перебираем всю очередь.
      if (++failures >= 3 || (cutOff && !c.preview)) {
        failures = 0;
        if (!c.preview && failedAt) {
          const { item, sec, mode, queue, history } = failedAt;
          Object.assign(state, { mode, queue, history });
          park(item, sec);
          queueChanged();
        }
        failedAt = null;
        toast('Треки не загружаются. Проверьте интернет и нажмите «Играть».');
        return;
      }
      const more = c.preview || state.queue.length || state.me; // в конце списка продолжит волна
      toast(`${c.track.source === 'soundcloud' ? 'SoundCloud не отдал этот трек' : 'Не удалось воспроизвести трек'}${more ? ' — включаю следующий' : ''}`);
      if (c.preview) void previewNext();
      else if (more) void next();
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
    if (Date.now() - sessionSaved > 10_000) { sessionSaved = Date.now(); saveSession(); }
  });
  deck.addEventListener('seeking', () => {
    if (deck !== audio || deck.dataset.trim) return;
    closeSegment();
    cancelMix();
    setMixStatus(false);
  });
  deck.addEventListener('seeked', () => {
    const trimmed = deck.dataset.trim;
    delete deck.dataset.trim;
    if (deck !== audio || !state.cur) return;
    const c = state.cur;
    if (trimmed) {
      c.segStart = audio.paused ? null : audio.currentTime;
      c.lastT = audio.currentTime;
      return;
    }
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
    if (sleep.atEnd && !c.preview) {
      // «в конце трека»: дальше тишина, а следующий трек ждёт кнопку «Играть»
      flushListen();
      setSleep(null);
      const following = state.queue.shift();
      if (following) {
        state.history.push({ track: c.track, reasons: c.reasons });
        park(following);
      }
      queueChanged();
      return;
    }
    if (repeatOne && !c.preview) {
      flushListen();
      c.outcomeSent = false; // следующее дослушивание тоже засчитается
      c.programmaticSeek = true;
      audio.currentTime = 0;
      audio.play().catch(() => {});
      return;
    }
    if (!c.preview) next();
  });
}

function isWave() { return state.mode === 'wave' || state.mode === 'mix'; }
let failedPreload = null;
let failures = 0; // ошибок воспроизведения подряд
let failedAt = null; // что играло перед первой из них
let sessionSaved = 0;
/** clear — убрать подобранное; keepReturned — кроме трека, с которого ушли кнопкой «Назад»; keepFade — сведение завершит сам playTrack. */
function invalidateQueue({ clear = false, keepReturned = false, keepFade = false } = {}) {
  state.queueEpoch++;
  state.refill = null;
  state.moving = null;
  state.exhausted = false;
  failedPreload = null;
  if (!keepFade) cancelMix();
  setMixStatus(false);
  if (clear) state.queue = state.queue.filter((i) => i.manual || (keepReturned && i.returned)); // добавленное вручную сыграет в любом случае
}
/** Очередь изменилась: обновить её везде, где она видна, и запомнить. */
function queueChanged() {
  if (onWavePage()) renderQueue();
  renderQueuePanel();
  saveSession();
}
/** Поставить трек в очередь: первым или следом за уже добавленными. */
function addToQueue(track, { first = false } = {}) {
  if (!state.cur) return playList([{ track }]);
  const mixing = fade?.started ? 1 : 0; // тот, что уже вступает, не трогаем
  state.queue = [...state.queue.slice(0, mixing), ...state.queue.slice(mixing).filter((i) => i.track.id !== track.id)];
  const at = first ? mixing : Math.max(mixing, state.queue.findLastIndex((i) => i.manual) + 1);
  state.queue.splice(at, 0, { track, reasons: ['Вы добавили в очередь'], manual: true });
  if (at === 0 && !fade) {
    cancelMix();
    prefetch(track);
    prepareMix();
  }
  toast(first ? 'Сыграет следующим' : 'Добавлено в очередь');
  queueChanged();
}
/** Перейти к треку очереди. Всё, что стояло до него, пропускаем. */
function jumpQueue(idx) {
  const item = state.queue[idx];
  if (!item) return;
  if (idx === 0 && fade?.started && finishMix(fade, { quick: true })) return;
  if (state.mode === 'preview') leavePreview();
  state.queue.splice(0, idx + 1);
  state.mode ??= 'wave';
  playTrack(item, { neutral: true });
  queueAfterStart();
}
function removeFromQueue(idx) {
  if (idx === 0 && fade?.started) return;
  const [removed] = state.queue.splice(idx, 1);
  if (removed) state.seen.add(removed.track.id); // волна не предложит его снова
  if (idx === 0) { cancelMix(); prefetch(state.queue[0]?.track); prepareMix(); }
  if (isWave() && state.queue.length < 3) void refillWave();
  queueChanged();
}

function queueAfterStart() {
  failedPreload = null;
  setMixStatus(false);
  prefetch(state.queue[0]?.track);
  prepareMix();
  if (isWave() && state.queue.length < 3) void refillWave();
  queueChanged();
}

async function next({ refresh = false, starting = false } = {}) {
  if (state.moving) return state.moving;
  if (refresh && isWave()) invalidateQueue({ clear: true, keepReturned: true });
  cancelMix();
  setMixStatus(false);
  const { early } = leaveCurrent();
  if (!starting && state.mode === 'wave' && early && !refresh) invalidateQueue({ clear: true, keepReturned: true });
  const epoch = state.queueEpoch;
  const task = (async () => {
    // плейлист или поиск закончился — музыка не обрывается, дальше похожее
    if (!state.queue.length && state.mode === 'list' && state.me && !starting) {
      state.mode = 'wave';
      toast('Список закончился — дальше похожее');
    }
    // переход между жанрами пройден — дальше обычная волна
    if (!state.queue.length && state.mode === 'bridge' && state.me && !starting) {
      state.mode = 'wave';
      toast('Переход завершён — дальше волна');
    }
    if (!state.queue.length && isWave()) await refillWave({ starting, retry: true });
    if (state.queueEpoch !== epoch) return;
    const item = state.queue.shift();
    if (item) {
      playTrack(item);
      queueAfterStart();
    } else if (state.refillError) {
      toast(state.refillError); // подобрать не вышло: пусть доиграет то, что есть, «Дальше» попробует ещё раз
    } else {
      audio.pause();
      state.cur = null;
      toast(starting ? 'Волне пока не из чего выбирать. Поставьте лайк паре треков.' : 'Очередь закончилась');
      renderPlayer();
      syncRows();
      queueChanged();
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
  state.refillError = null;
  const task = (async () => {
    try {
      const data = await api('/api/wave' + (mode === 'mix' ? '/mix' : '') + '?' + query);
      if (epoch !== state.queueEpoch || mode !== state.mode || user !== state.me?.id) return;
      const blocked = new Set([...state.seen, ...state.queue.map((i) => i.track.id), state.cur?.track.id]);
      const added = data.items.filter((i) => { if (blocked.has(i.track.id)) return false; blocked.add(i.track.id); return true; });
      state.queue.push(...added);
      state.exhausted = !added.length;
      state.profile = data.profile;
      if (state.queue[0] && !readyNext) prefetch(state.queue[0].track);
      prepareMix();
      queueChanged();
      if (onWavePage()) renderProfileChips();
    } catch (e) {
      if (epoch !== state.queueEpoch) return;
      state.refillError = e.message;
      if (!retry) toast(e.message);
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
  queueChanged();
  return next({ starting: true });
}

function togglePlayback() {
  const c = state.cur;
  if (!c) return;
  if (c.parked != null || audio.error) { // звук ещё не загружен или не загрузился
    playTrack({ track: c.track, reasons: c.reasons }, { startAt: c.parked ?? c.lastT ?? 0, preview: c.preview, neutral: true, back: true });
    if (!c.preview) queueAfterStart();
  } else if (!audio.paused) audio.pause();
  else if (audio.ended && !c.preview) void next();
  else audio.play().catch(() => toast('Нажмите ещё раз, чтобы включить звук'));
}
// ---------- плеер: UI ----------
function setToggle(playing) {
  $('#p-toggle').innerHTML = icon(playing ? 'pause' : 'play', 20);
  $('#p-toggle').title = playing ? 'Пауза' : 'Играть';
  const t = state.cur?.track;
  document.title = playing && t ? `${t.title} — ${t.artist.username}` : 'NEYAMI';
  updateWaveButtons();
  syncRows();
}
let loadingTimer = null;
function setLoading(on) {
  $('#p-toggle').classList.toggle('loading', Boolean(on));
  clearTimeout(loadingTimer);
  if (!on) {
    if ($('#p-reasons').dataset.waiting) showReasons();
    return;
  }
  // длинный микс SoundCloud отдаёт сотнями кусочков — говорим, чего ждём
  loadingTimer = setTimeout(() => {
    if (state.cur?.track.source !== 'soundcloud') return;
    $('#p-reasons').dataset.waiting = '1';
    $('#p-reasons').textContent = (state.cur.track.duration ?? 0) > 1200 ? 'Загружаю длинный трек с SoundCloud, это займёт немного времени…' : 'Загружаю с SoundCloud…';
  }, 3000);
}
function showReasons() {
  const box = $('#p-reasons');
  delete box.dataset.waiting;
  box.textContent = state.cur?.reasons.length ? 'Почему этот трек: ' + state.cur.reasons.join(' · ') : '';
}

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
const MAX_ANALYSIS = 600; // секунд: часовой микс в развёрнутом виде занял бы гигабайты памяти
const canAnalyze = !/iPhone|iPad|iPod|Android/i.test(navigator.userAgent) && (navigator.deviceMemory ?? 8) >= 4;
function scheduleAnalysis(track, delay) {
  if (!canAnalyze || !state.me || track.features || !(track.duration <= MAX_ANALYSIS) || analysis.done.has(track.id)) return;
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
  updateWaveButtons();
  const c = state.cur;
  $('#player').classList.toggle('hidden', !c);
  if (!c) return;
  const t = c.track;
  $('#p-title').innerHTML = `${esc(t.title)} ${t.explicit ? '<span class="badge">18+</span>' : ''}`;
  $('#p-artist').innerHTML = `<a href="${artistHref(t)}">${esc(t.artist.username)}</a>`;
  const art = $('#p-art');
  const thumb = art.querySelector('img');
  art.hidden = !t.artwork;
  if (t.artwork) thumb.src = t.artwork; else thumb.removeAttribute('src');
  renderCover();
  const liked = reactionOf(t) > 0;
  $('#p-like').innerHTML = icon(liked ? 'heartFill' : 'heart');
  $('#p-like').classList.toggle('active', liked);
  showReasons();
  $('#p-drop').title = `К лучшему моменту (${fmt(t.moment.start)})`;
}

function updateProgress() {
  const d = length();
  $('#p-dur').textContent = fmt(d);
  if (seekDragging) return; // пока тянут ползунок, показываем выбранное место
  $('#p-time').textContent = fmt(position());
  $('#p-seek').value = d > 0 ? Math.round((position() / d) * 1000) : 0;
}

let seekDragging = false;
$('#p-seek').addEventListener('input', (e) => {
  seekDragging = true;
  $('#p-time').textContent = fmt((e.target.value / 1000) * length());
});
$('#p-seek').addEventListener('change', (e) => {
  seekDragging = false;
  if (length() > 0) seekTo((e.target.value / 1000) * length());
});
// Ползунок вернули на прежнее место — change не придёт, а время должно идти дальше
for (const type of ['pointerup', 'pointercancel', 'blur']) {
  $('#p-seek').addEventListener(type, () => setTimeout(() => {
    if (!seekDragging) return;
    seekDragging = false;
    updateProgress();
  }));
}
$('#p-toggle').addEventListener('click', togglePlayback);
$('#p-next').addEventListener('click', skip);
$('#p-prev').addEventListener('click', previous);

// Громкость: ползунок (квадратичная шкала — так слух воспринимает ровнее) и кнопка «без звука»
{
  const slider = $('#p-volume');
  const mute = $('#p-mute');
  const show = () => {
    const level = muted ? 0 : userVolume;
    slider.value = Math.round(Math.sqrt(level) * 100);
    slider.style.setProperty('--fill', `${slider.value}%`);
    mute.innerHTML = icon(level === 0 ? 'mute' : 'volume', 18);
    mute.title = level === 0 ? 'Включить звук' : 'Без звука';
  };
  const apply = () => { applyGains(); show(); };
  // шаг считаем от выбранной громкости: при выключенном звуке ползунок показывает 0
  const step = (by) => {
    slider.value = Math.max(0, Math.min(100, Math.round(Math.sqrt(userVolume) * 100) + by));
    slider.oninput();
  };
  slider.oninput = () => {
    userVolume = (slider.value / 100) ** 2;
    muted = false;
    try { localStorage.setItem('neyami.volume', String(userVolume)); } catch { /* private browser */ }
    apply();
  };
  mute.onclick = () => {
    if (!muted && userVolume === 0) userVolume = 0.5;
    else muted = !muted;
    apply();
  };
  // колёсико мыши над ползунком
  slider.addEventListener('wheel', (e) => {
    e.preventDefault();
    step(-Math.sign(e.deltaY) * 5);
  }, { passive: false });
  if (smoothSupported) apply();
  else $('.p-volume').hidden = true; // на iPhone громкость только кнопками телефона
  // ↑ ↓ — громкость, M — без звука
  addEventListener('keydown', (e) => {
    if (e.defaultPrevented || busyWithUi() || !smoothSupported || e.altKey || e.ctrlKey || e.metaKey || !state.cur || state.mode === 'preview') return;
    if (e.target.closest?.('input, textarea, select, [contenteditable]')) return;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      step(e.key === 'ArrowUp' ? 5 : -5);
    }
    if (e.code === 'KeyM') mute.onclick();
  });
}

// Повтор текущего трека
{
  const button = $('#p-repeat');
  button.onclick = () => {
    repeatOne = !repeatOne;
    button.classList.toggle('active', repeatOne);
    button.setAttribute('aria-pressed', String(repeatOne));
    if (repeatOne && fade) cancelMix();
    prepareMix();
    toast(repeatOne ? 'Трек будет повторяться' : 'Повтор выключен');
  };
}
$('#p-drop').addEventListener('click', () => {
  const c = state.cur;
  if (!c) return;
  seekTo(c.track.moment.start, { programmatic: true }); // переход к дропу — не сигнал для тепловой карты
});
$('#p-like').addEventListener('click', () => {
  const t = state.cur?.track;
  if (t) void react(t, reactionOf(t) > 0 ? 0 : 1);
});
$('#p-dislike').addEventListener('click', async () => {
  const c = state.cur;
  if (!c) return;
  if (state.mode === 'preview') {
    void react(c.track, -1);
    return previewAction('no');
  }
  if (!await react(c.track, -1)) return;
  toast('Понял, такого меньше');
  if (state.cur !== c) return;
  if (fade?.started) { // следующий уже вступает — быстро заканчиваем сведение, остальное волна подберёт заново
    const sent = c.outcomeSent;
    c.outcomeSent = true; // это не «дослушал»
    if (finishMix(fade, { quick: true })) {
      if (isWave()) { invalidateQueue({ clear: true, keepReturned: true }); queueAfterStart(); }
      return;
    }
    c.outcomeSent = sent;
  }
  if (!skipSmoothly({ refresh: true })) next({ refresh: true });
});

// ---------- Таймер сна ----------
/** minutes — через сколько остановиться, 'end' — после этого трека, null — выключить. */
function setSleep(minutes) {
  clearInterval(sleep.ticker);
  clearInterval(sleep.fading);
  Object.assign(sleep, { until: 0, atEnd: minutes === 'end', ticker: null, fading: null });
  if (sleepGain !== 1) { sleepGain = 1; applyGains(); }
  if (sleep.atEnd && fade) cancelMix();
  if (Number.isFinite(minutes) && minutes > 0) {
    sleep.until = Date.now() + minutes * 60_000;
    sleep.ticker = setInterval(tickSleep, 1000);
  }
  showSleep();
}
function tickSleep() {
  if (sleep.fading) return;
  showSleep();
  if (Date.now() < sleep.until) return;
  if (audio.paused || !state.cur) return setSleep(null);
  // последние секунды звук плавно уходит, чтобы не разбудить тишиной
  const t0 = performance.now();
  const seconds = smoothSupported ? 10 : 0;
  sleep.fading = setInterval(() => {
    const left = seconds ? 1 - (performance.now() - t0) / (seconds * 1000) : 0;
    if (left > 0 && !audio.paused) { sleepGain = left * left; applyGains(); return; }
    audio.pause();
    setSleep(null);
  }, 60);
}
function showSleep() {
  const button = $('#p-sleep');
  const minutes = Math.max(1, Math.ceil((sleep.until - Date.now()) / 60_000));
  button.hidden = !sleep.until && !sleep.atEnd;
  button.innerHTML = `${icon('clock', 16)}<span>${sleep.atEnd ? 'конец трека' : `${minutes} мин`}</span>`;
  button.title = sleep.atEnd ? 'Таймер сна: остановка в конце трека' : `Таймер сна: остановка через ${minutes} мин`;
}
function sleepMenu(anchor) {
  const on = sleep.until || sleep.atEnd;
  const pick = (value, said) => () => { setSleep(value); toast(said); };
  openMenu(anchor, [
    ...[15, 30, 45, 60, 90].map((m) => ({ label: `Через ${m} минут`, icon: 'clock', act: pick(m, `Музыка остановится через ${m} минут`) })),
    { label: 'В конце трека', icon: 'music', checked: sleep.atEnd, act: pick('end', 'Музыка остановится, когда трек закончится') },
    ...(on ? [null, { label: 'Выключить таймер', icon: 'x', act: pick(null, 'Таймер сна выключен') }] : []),
  ], { title: 'Таймер сна', reopen: true });
}
$('#p-sleep').onclick = (e) => sleepMenu(e.currentTarget);

// ---------- Обложка во весь экран: щелчок по обложке в плеере. Сам плеер остаётся под рукой ----------
const cover = $('#cover');
function renderCover() {
  if (cover.hidden || !state.cur) return;
  const t = state.cur.track;
  if (!t.artwork) return closeCover();
  $('#cover-title').textContent = t.title;
  $('#cover-artist').textContent = t.artist.username;
  $('#cover-artist').href = artistHref(t);
  const big = cover.querySelector('.cover-art');
  if (big.dataset.for === t.artwork) return;
  big.dataset.for = t.artwork;
  // Сразу показываем ту, что уже загружена для плеера, и меняем на крупную, когда она придёт
  big.src = cover.querySelector('.cover-back').src = t.artwork;
  const sharp = new Image();
  sharp.onload = () => { if (big.dataset.for === t.artwork) big.src = sharp.src; };
  sharp.src = t.artwork.replace('-t300x300.', '-t500x500.');
}
function openCover() {
  cover.hidden = false;
  $('#p-art').setAttribute('aria-expanded', 'true');
  renderCover();
}
function closeCover() {
  if (cover.contains(document.activeElement)) $('#p-art').focus();
  cover.hidden = true;
  $('#p-art').setAttribute('aria-expanded', 'false');
}
$('#p-art').addEventListener('click', (e) => {
  if (!cover.hidden) return closeCover();
  openCover();
  if (!e.detail) cover.querySelector('.cover-close').focus(); // открыли с клавиатуры
});
cover.addEventListener('click', closeCover); // в любом месте, в том числе по ссылке на артиста
addEventListener('hashchange', closeCover);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !cover.hidden && !busyWithUi()) closeCover(); });

// ---------- Очередь в плеере: видна с любой страницы ----------
const queuePanel = popover($('#p-queue'), $('#queue-panel'), { onOpen: () => renderQueuePanel() });
function renderQueuePanel() {
  if (!queuePanel.open) return;
  const rows = state.queue.slice(0, 50).map(({ track: t, manual }, i) => `
    <div class="q-row" data-idx="${i}">
      <button class="q-play" data-q="play" title="Включить сейчас">
        <span class="q-art">${t.artwork ? `<img src="${esc(t.artwork)}" alt="" loading="lazy">` : icon('music', 15)}</span>
        <span class="q-text"><b>${esc(t.title)}</b><small>${esc(t.artist.username)}${manual ? ' · добавлено вами' : ''}</small></span></button>
      <button class="icon-btn" data-q="remove" title="Убрать из очереди" aria-label="Убрать из очереди">${icon('x', 15)}</button>
    </div>`).join('');
  $('#queue-list').innerHTML = rows || `<p class="muted">${isWave() ? 'Подбираю…' : 'Дальше пусто. Когда трек закончится, продолжит волна.'}</p>`;
}
$('#queue-list').onclick = (e) => {
  const button = e.target.closest('[data-q]');
  if (!button) return;
  const idx = Number(button.closest('.q-row').dataset.idx);
  if (button.dataset.q === 'play') jumpQueue(idx); else removeFromQueue(idx);
};
$('#queue-panel').addEventListener('click', (e) => { if (e.target.closest('a')) queuePanel.close(); });

// ---------- Меню трека: одно и то же в плеере и в списках ----------
/** Пункты меню трека. extra — что добавляет страница, например «Убрать из плейлиста». */
function trackMenu(track, { player = false, extra = [] } = {}) {
  const sc = track.source === 'soundcloud';
  const mine = !sc && state.me && state.me.id === track.artist.id;
  const kept = saved.has(track.version);
  return [
    ...(player || track.drm ? [] : [
      { label: 'Играть следующим', icon: 'next', act: () => addToQueue(track, { first: true }) },
      { label: 'Добавить в очередь', icon: 'queue', act: () => addToQueue(track) },
    ]),
    { label: 'Добавить в плейлист…', icon: 'plus', act: (anchor) => playlistMenu(anchor, track) },
    ...extra,
    null,
    ...(track.drm || player ? [] : [{ label: `С лучшего момента (${fmt(track.moment.start)})`, icon: 'target',
      act: () => playList([{ track }], 0, { startAt: track.moment.start }) }]),
    ...(sc ? [{ label: 'Похожие треки', icon: 'wave', act: () => { location.hash = `#/similar/${track.id}`; } }] : []),
    { label: sc ? 'Страница артиста' : 'Профиль автора', icon: 'user', act: () => { location.hash = artistHref(track); } },
    ...(offlineReady && !track.drm ? [{ label: kept ? 'Убрать с устройства' : 'Сохранить на устройстве', icon: kept ? 'check' : 'download', act: () => keepTrack(track) }] : []),
    ...(sc && track.link ? [{ label: 'Открыть на SoundCloud', icon: 'external', href: track.link }] : []),
    ...(mine ? [{ label: 'Удалить', icon: 'trash', danger: true, act: () => deleteTrack(track) }] : []),
    ...(!sc && !mine ? [{ label: 'Пожаловаться', icon: 'flag', act: () => reportTrack(track) }] : []),
  ];
}
async function keepTrack(track) {
  try {
    const added = await toggleSaved({ ...track, my_reaction: reactionOf(track) });
    toast(added ? 'Сохранено на устройстве' : 'Удалено с устройства');
    syncRows();
    if (location.hash === '#/saved') await renderSaved();
  } catch (error) {
    toast(error.name === 'QuotaExceededError' ? 'На устройстве недостаточно места' : 'Не удалось сохранить. Проверьте соединение и место на диске.');
  }
}
async function deleteTrack(track) {
  if (!await confirmBox({ title: `Удалить «${track.title}»?`, text: 'Трек исчезнет для всех на этом сервере. Вернуть его не получится.', ok: 'Удалить' })) return;
  try { await api(`/api/tracks/${track.id}`, { method: 'DELETE' }); }
  catch (e) { return toast(e.message); }
  if (saved.has(track.version)) await toggleSaved(track).catch(() => toast('Файл остался на устройстве. Уберите его на странице «На устройстве».'));
  for (const row of document.querySelectorAll(`.track[data-id="${track.id}"]`)) row.remove();
  toast('Трек удалён');
}

// Свои плейлисты
async function playlistMenu(anchor, track) {
  if (!state.me) return (location.hash = '#/login');
  let playlists;
  try { ({ playlists } = await api('/api/playlists?track=' + track.id)); }
  catch (e) { return toast(e.message); }
  openMenu(anchor, [
    { label: 'Новый плейлист…', icon: 'plus', act: async () => {
      const title = await askText({ title: 'Новый плейлист', placeholder: 'Например, «В дорогу»', ok: 'Создать' });
      if (title) await createPlaylist(title, [track.id]);
    } },
    ...(playlists.length ? [null] : []),
    ...playlists.map((p) => ({ label: p.title, icon: 'list', checked: p.has, act: async () => {
      try {
        if (p.has) await api(`/api/playlists/${p.id}/tracks/${track.id}`, { method: 'DELETE' });
        else await api(`/api/playlists/${p.id}/tracks`, { method: 'POST', body: { track_ids: [track.id] } });
        toast(p.has ? `Убрано из «${p.title}»` : `Добавлено в «${p.title}»`);
      } catch (e) { toast(e.message); }
    } })),
  ], { title: 'В плейлист', reopen: true });
}
async function createPlaylist(title, trackIds = []) {
  try {
    const { playlist } = await api('/api/playlists', { method: 'POST', body: { title, track_ids: trackIds } });
    toast(trackIds.length ? `Плейлист «${playlist.title}» создан, треков: ${playlist.count}` : `Плейлист «${playlist.title}» создан`);
    return playlist;
  } catch (e) { toast(e.message); return null; }
}

$('#p-more').onclick = (e) => {
  const t = state.cur?.track;
  if (!t) return;
  openMenu(e.currentTarget, [
    ...trackMenu(t, { player: true }), null,
    ...($('#p-dislike').offsetParent ? [] : [{ label: 'Не то, такого меньше', icon: 'dislike', act: () => $('#p-dislike').click() }]), // на телефоне этих кнопок в плеере нет
    ...($('#p-repeat').offsetParent ? [] : [{ label: 'Повторять трек', icon: 'repeat', checked: repeatOne, act: () => $('#p-repeat').click() }]),
    ...($('#p-transition').offsetParent || !smoothSupported ? [] : [{ label: `Переход: ${transitions[transition].title}…`, icon: 'mix', act: transitionMenu }]),
    ...($('#p-eq').offsetParent || !smoothSupported ? [] : [{ label: 'Эквалайзер…', icon: 'sliders', act: () => $('#p-eq').click() }]),
    { label: 'Таймер сна…', icon: 'clock', checked: Boolean(sleep.until || sleep.atEnd), act: sleepMenu },
    ...(matchMedia('(hover: hover)').matches ? [{ label: 'Горячие клавиши', icon: 'keyboard', act: showHotkeys }] : []),
  ]);
};
// Уведомления и конец страницы — всегда над плеером, какой бы высоты он ни был
new ResizeObserver(() => document.documentElement.style.setProperty('--player', `${$('#player').offsetHeight}px`)).observe($('#player'));

const showHotkeys = () => showKeys('Горячие клавиши', [['Пробел', 'играть или пауза'], ['← →', 'перемотка на 10 секунд'], ['↑ ↓', 'громкость'],
  ['N', 'следующий трек'], ['P', 'предыдущий трек'], ['L', 'нравится'], ['M', 'без звука'], ...(isDesktopApp ? [['Alt + ←', 'назад']] : [])]);

function transitionMenu(anchor) {
  const select = $('#p-transition');
  openMenu(anchor, Object.entries(transitions).map(([id, preset]) => ({ label: preset.title, icon: 'mix', checked: id === transition,
    act: () => { select.value = id; select.onchange({ target: select }); } })), { title: 'Переход между треками', reopen: true });
}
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

// Эквалайзер: готовые настройки и 5 полос, запоминается на устройстве
{
  const button = $('#p-eq');
  const panel = $('#eq-panel');
  const bands = $('#eq-bands');
  let saveTimer;
  const store = (gains) => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { try { localStorage.setItem('neyami.eq', JSON.stringify(gains)); } catch { /* private browser */ } }, 300);
  };
  const show = (gains) => {
    const current = presetOf(gains);
    for (const chip of panel.querySelectorAll('[data-preset]')) chip.setAttribute('aria-pressed', String(chip.dataset.preset === current));
    bands.querySelectorAll('input').forEach((input, i) => {
      input.value = gains[i];
      input.nextElementSibling.textContent = `${gains[i] > 0 ? '+' : ''}${gains[i]} дБ`;
    });
    button.classList.toggle('active', !isFlat(gains));
    button.title = isFlat(gains) ? 'Эквалайзер' : `Эквалайзер: ${PRESETS[current]?.title ?? 'своя настройка'}`;
  };
  const set = (gains) => {
    eq.set(gains);
    show(eq.gains);
    store(eq.gains);
  };
  $('#eq-presets').innerHTML = Object.entries(PRESETS)
    .map(([id, p]) => `<button type="button" class="chip" data-preset="${id}" aria-pressed="false">${p.title}</button>`).join('');
  bands.innerHTML = BAND_LABELS.map((label, i) => `<label class="eq-band"><span>${label}</span>
    <input type="range" min="${-MAX_DB}" max="${MAX_DB}" step="1" value="0" data-band="${i}" aria-label="${label}"><output>0 дБ</output></label>`).join('');
  $('#eq-presets').onclick = (e) => {
    const chip = e.target.closest('[data-preset]');
    if (chip) set(PRESETS[chip.dataset.preset].gains);
  };
  bands.oninput = (e) => {
    if (!e.target.dataset.band) return;
    const gains = eq.gains;
    gains[Number(e.target.dataset.band)] = Number(e.target.value);
    set(gains);
  };
  $('#eq-reset').onclick = () => set(PRESETS.flat.gains);
  popover(button, panel);
  if (smoothSupported) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem('neyami.eq')); } catch { /* нет сохранённого */ }
    eq.set(normalizeGains(saved));
    show(eq.gains);
  } else button.hidden = true;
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

/** Оценка трека; видна сразу в плеере и во всех списках. → получилось ли */
async function react(track, value) {
  if (!state.me) { location.hash = '#/login'; return false; }
  try {
    await api(`/api/tracks/${track.id}/react`, { method: 'POST', body: { value } });
  } catch (e) { toast(e.message); return false; }
  if (state.cur?.track.id === track.id) renderPlayer();
  syncRows();
  return true;
}

// ============================================================
// Отрисовка списков треков
// ============================================================

// Артист SoundCloud открывается своей страницей: адрес профиля — первая часть ссылки на трек
const artistSlug = (t) => /^https:\/\/soundcloud\.com\/([\w-]+)\//.exec(t.link ?? '')?.[1];
const artistHref = (t) => t.source !== 'soundcloud' ? '#/u/' + encodeURIComponent(t.artist.username)
  : artistSlug(t) ? '#/artist/' + artistSlug(t) : '#/search/' + encodeURIComponent(t.artist.username);
const plays = (n) => n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + ' млн' : n >= 1e3 ? Math.round(n / 1e3) + ' тыс' : String(n);

function trackRow(item, idx) {
  const t = item.track;
  const sc = t.source === 'soundcloud';
  const now = state.cur?.track.id === t.id;
  const playing = now && !audio.paused;
  const liked = reactionOf(t) > 0;
  const cover = t.artwork ? `<img src="${esc(t.artwork)}" alt="" loading="lazy">` : '';
  // такие треки правообладатель разрешает слушать только в приложении SoundCloud — ведём туда
  const play = t.drm && t.link
    ? `<a class="play ${t.artwork ? 'cover' : ''}" href="${esc(t.link)}" target="_blank" rel="noopener noreferrer" title="Слушать на SoundCloud">${cover}${icon('external', 16)}</a>`
    : `<button class="play ${t.artwork ? 'cover' : ''}" data-act="play" data-state="${playing ? 'pause' : 'play'}" title="${playing ? 'Пауза' : 'Играть'}">${cover}${icon(playing ? 'pause' : 'play', 16)}</button>`;
  return `
  <div class="track ${now ? 'now' : ''} ${t.drm ? 'drm' : ''}" data-idx="${idx}" data-id="${t.id}" data-version="${esc(t.version)}">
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
      <button data-act="like" class="icon-btn ${liked ? 'active' : ''}" title="Нравится">${icon(liked ? 'heartFill' : 'heart')}</button>
      <button data-act="more" class="icon-btn" title="Ещё" aria-label="Ещё" aria-haspopup="menu">${icon('dots')}</button>
    </div>
  </div>`;
}

/** Обновляет уже показанные строки: что играет, что нравится, что сохранено. */
function syncRows() {
  const id = state.cur?.track.id;
  for (const row of document.querySelectorAll('.track[data-id]')) {
    const rowId = Number(row.dataset.id);
    const now = rowId === id;
    row.classList.toggle('now', now);
    const play = $('[data-act=play]', row);
    const want = now && !audio.paused ? 'pause' : 'play';
    if (play && play.dataset.state !== want) {
      play.dataset.state = want;
      play.title = want === 'pause' ? 'Пауза' : 'Играть';
      $('.i', play).outerHTML = icon(want, 16);
    }
    const like = $('[data-act=like]', row);
    const liked = (reactions.get(rowId) ?? 0) > 0;
    if (like && reactions.has(rowId) && like.classList.contains('active') !== liked) {
      like.classList.toggle('active', liked);
      like.innerHTML = icon(liked ? 'heartFill' : 'heart');
    }
    const keep = $('[data-act=save]', row);
    const kept = keep && saved.has(row.dataset.version);
    if (keep && keep.classList.contains('active') !== kept) {
      keep.classList.toggle('active', kept);
      keep.title = kept ? 'Убрать с устройства' : 'Сохранить на устройстве';
      keep.innerHTML = icon(kept ? 'check' : 'download');
    }
  }
}

/**
 * Список треков. onPlay(номер) — своё поведение кнопки «Играть» (очередь волны),
 * menu(трек, номер) — дополнительные пункты меню.
 */
function renderTrackList(container, items, { onPlay = null, menu = null, empty = 'Пока пусто.' } = {}) {
  if (!items.length) {
    container.innerHTML = `<p class="empty">${esc(empty)}</p>`;
    return;
  }
  container.innerHTML = `<div class="tracks">${items.map(trackRow).join('')}</div>`;
  container.onclick = async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const idx = Number(btn.closest('.track').dataset.idx);
    const { track } = items[idx];
    const act = btn.dataset.act;
    if (act === 'play') {
      if (state.cur?.track.id === track.id && state.mode !== 'preview') togglePlayback();
      else if (onPlay) onPlay(idx);
      else playList(items, idx);
    } else if (act === 'save') {
      btn.disabled = true;
      await keepTrack(track);
      btn.disabled = false;
    } else if (act === 'like') await react(track, reactionOf(track) > 0 ? 0 : 1);
    else if (act === 'more') openMenu(btn, trackMenu(track, { extra: menu?.(track, idx) ?? [] }));
  };
}
/** Дописывает новые строки в конец уже показанного списка. */
function appendRows(container, items, from) {
  const list = container.firstElementChild;
  if (!from || !list?.classList.contains('tracks')) return false;
  list.insertAdjacentHTML('beforeend', items.slice(from).map((item, i) => trackRow(item, from + i)).join(''));
  return true;
}

async function reportTrack(track) {
  if (!state.me) return (location.hash = '#/login');
  const reason = await choose({
    title: 'Что не так с треком?', text: 'Жалобы принимаются только на нарушение закона или прав, не на «не нравится».',
    options: [{ value: 'copyright', label: 'Нарушает авторские права' }, { value: 'illegal', label: 'Незаконный контент' },
      { value: 'spam', label: 'Спам' }, { value: 'impersonation', label: 'Выдаёт себя за другого' }],
  });
  if (!reason) return;
  try {
    await api(`/api/tracks/${track.id}/report`, { method: 'POST', body: { reason } });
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
  artist: renderArtist,
  similar: renderSimilar,
  playlist: renderPlaylist,
  lists: renderLists,
  list: renderOwnList,
  history: renderHistory,
  likes: () => requireLogin() && renderList('Мне нравится', '/api/likes', { mix: true }),
  saved: renderSaved,
  taste: renderTaste,
  mine: renderMine,
  upload: renderUpload,
  new: () => renderList('Новое', '/api/tracks'),
  top: () => renderList('Лучшее', '/api/tracks?sort=top'),
  following: () => requireLogin() && renderList('Новое от подписок', '/api/tracks?feed=following'),
  tag: renderTag,
  u: renderProfile,
  login: renderLogin,
};

const PUBLIC_PAGES = new Set(['wave', 'login', 'saved']); // остальное сервер отдаёт только своим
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
let goingBack = false;
// На телефоне «Назад» живёт в шапке: она не уезжает при прокрутке, а в приложении с экрана «Домой» другой кнопки нет
const compact = matchMedia('(max-width: 760px), (max-height: 500px)');
const placeBack = () => (compact.matches ? $('.side') : $('.topbar')).prepend(back);
compact.addEventListener('change', placeBack);
placeBack();
back.onclick = () => {
  const target = trail.pop() || '#/wave';
  lastPage = target;
  goingBack = true;
  location.replace(target);
};
// Назад: Alt + ← и боковая кнопка мыши. В браузере это и так история вкладки, в приложении — наша кнопка.
const isDesktopApp = /Electron/.test(navigator.userAgent);
if (isDesktopApp) {
  addEventListener('mouseup', (e) => { if (e.button === 3 && !back.hidden) { e.preventDefault(); back.click(); } });
}
addEventListener('keydown', (e) => {
  if (e.defaultPrevented || busyWithUi() || e.target.closest?.('input, textarea, select, [contenteditable]')) return;
  if (isDesktopApp && e.altKey && e.key === 'ArrowLeft' && !back.hidden) { e.preventDefault(); back.click(); }
  // пробел — пауза/играть на любой странице (на «Открытиях» свои клавиши)
  if (e.altKey || e.ctrlKey || e.metaKey || !state.cur || state.mode === 'preview') return;
  if (e.key === ' ' && !e.target.closest?.('button, summary')) { e.preventDefault(); if (!e.repeat) togglePlayback(); }
  // ← → — перемотка на 10 секунд
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && length() > 0) {
    e.preventDefault();
    seekTo(position() + (e.key === 'ArrowLeft' ? -10 : 10));
  }
  if (e.repeat) return;
  if (e.code === 'KeyN') skip();
  if (e.code === 'KeyP') previous();
  if (e.code === 'KeyL') $('#p-like').click();
});
// После щелчка мышью кнопка и ползунок не держат фокус: иначе пробел нажимал бы их, а не паузу
let byPointer = false;
addEventListener('pointerdown', () => { byPointer = true; }, true);
addEventListener('keydown', () => { byPointer = false; }, true);
document.addEventListener('click', (e) => { if (e.detail) e.target.closest?.('button:not(form button, dialog button, .menu button)')?.blur(); });
document.addEventListener('change', (e) => { if (byPointer && e.target.matches?.('input[type=range], .player select')) e.target.blur(); });

// Обложка не загрузилась — остаётся обычная кнопка или значок, а не «битая картинка»
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement)) return;
  if (img.closest('#p-art')) { img.parentElement.hidden = true; closeCover(); return; }
  if (img.closest('#cover')) return; // крупная не пришла — остаётся прежняя
  const holder = img.parentElement;
  if (holder?.classList.contains('cover')) holder.classList.remove('cover');
  if (holder?.matches('.tile-art, .q-art')) holder.innerHTML = icon(holder.dataset.fallback ?? 'music', holder.matches('.q-art') ? 15 : 28);
  else img.remove();
}, true);

// Страницы, которые «Назад» возвращает такими, какими их оставили: с подгруженным списком и на том же месте
const KEPT_PAGES = new Set(['search', 'open', 'artist', 'similar', 'playlist', 'sources', 'tag', 'u']);
const pages = new Map(); // адрес → { nodes, scroll }
const scrolls = new Map(); // остальные страницы открываются заново, но с прежнего места
let shown = null; // { key, name, ready }
let visit = 0;
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

async function router() {
  const mine = ++visit;
  const here = location.hash.split('?')[0] || '#/wave';
  let returning = goingBack;
  goingBack = false;
  if (lastPage && lastPage !== here && lastPage !== '#/login') {
    if (trail.at(-1) === here) { trail.pop(); returning = true; }
    else trail.push(lastPage);
    if (trail.length > 50) trail.shift();
  }
  if (trail.at(-1) === here) trail.pop();
  lastPage = here;
  back.hidden = !trail.length && here === '#/wave';
  if (shown?.ready && shown.key !== here) {
    scrolls.set(shown.key, scrollY);
    if (KEPT_PAGES.has(shown.name)) {
      pages.delete(shown.key);
      pages.set(shown.key, { nodes: [...view.childNodes], scroll: scrollY });
      if (pages.size > 12) pages.delete(pages.keys().next().value);
    }
  }
  const [name, ...rest] = (location.hash.replace(/^#\/?/, '').split('?')[0] || 'wave').split('/');
  let arg;
  try { arg = decodeURIComponent(rest.join('/')); } catch { arg = ''; }
  const section = { list: 'lists', playlist: 'sources', artist: 'sources' }[name] ?? name;
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('on', a.dataset.nav === section));
  // на телефоне разделы — в одной прокручиваемой строке: открытый должен быть виден
  const current = document.querySelector('nav a.on');
  if (current) current.parentElement.scrollLeft = current.offsetLeft - current.parentElement.offsetLeft - 40;
  stopPreview(); // пробы живут только на открытой странице «Открытия»
  if (!state.me && !PUBLIC_PAGES.has(name) && !requireLogin()) return;
  const fn = Object.hasOwn(routes, name) ? routes[name] : routes.wave;
  const page = (shown = { key: here, name, ready: false, failed: false });
  view.onclick = null;
  if (openedByUser === location.hash) returning = false; // ссылку вставили заново — открываем, а не возвращаемся
  const kept = returning && pages.get(here);
  pages.delete(here);
  if (kept) {
    view.replaceChildren(...kept.nodes);
    page.ready = true;
    syncRows();
    window.scrollTo(0, kept.scroll);
    return;
  }
  window.scrollTo(0, 0);
  view.innerHTML = '<p class="muted">Загрузка…</p>';
  try { await fn(arg, { returning }); }
  catch (e) {
    if (mine !== visit) return; // человек уже на другой странице
    page.failed = true;
    view.innerHTML = `<p class="muted">${esc(e.message)}</p>`;
  }
  if (mine !== visit) return;
  page.ready = !page.failed;
  if (returning && scrolls.has(here)) window.scrollTo(0, scrolls.get(here));
}

async function renderSaved() {
  const page = document.createElement('section');
  view.replaceChildren(page);
  page.innerHTML = '<h1>На устройстве</h1><p class="muted">Сохранять треки на устройство можно, только когда NEYAMI открыт по HTTPS или на том же компьютере, где он запущен.</p>';
  if (!offlineReady) return;
  const items = await savedTracks();
  if (!page.isConnected) return;
  // сердечки могли измениться после сохранения — пока есть связь, берём свежие
  if (state.me && items.length) {
    await api('/api/tracks?ids=' + items.map((i) => i.track.id).slice(0, 200).join(',')).catch(() => {});
    if (!page.isConnected) return;
  }
  const mb = items.reduce((sum, i) => sum + i.bytes, 0) / 1048576;
  page.innerHTML = `<h1>На устройстве</h1><p class="lead">${mb.toFixed(1)} МБ · Играет без интернета. Доступно всем в этом профиле браузера, даже после выхода.</p>
    ${items.length > 1 ? `<div class="row list-head"><button class="primary" id="saved-play">${icon('play', 16)} Слушать</button><button class="ghost" id="saved-shuffle">${icon('shuffle', 16)} Вперемешку</button></div>` : ''}<div id="saved-list"></div>`;
  if (items.length > 1) {
    $('#saved-play').onclick = () => playList(items);
    $('#saved-shuffle').onclick = () => playList(shuffled(items));
  }
  if (items.length) renderTrackList($('#saved-list'), items);
  else $('#saved-list').innerHTML = `<p class="empty">Нажмите «…» у любого трека, например в <a href="#/likes">«Мне нравится»</a>, и выберите «Сохранить на устройстве». Он будет играть без сети.</p>`;
}

async function renderList(title, url, { mix = false, empty = 'Пока пусто.' } = {}) {
  const route = location.hash;
  const { tracks } = await api(url);
  if (route !== location.hash) return;
  view.innerHTML = `<h1>${esc(title)}</h1>${tracks.length ? `<div class="row list-head"><button id="likes-play" class="primary">${icon('play', 16)} Слушать</button>
    <button id="likes-shuffle" class="ghost">${icon('shuffle', 16)} Вперемешку</button>
    ${mix ? `<button id="likes-mix" class="ghost">${icon('mix', 17)} Микс из лайков</button>` : ''}</div>` : ''}<div id="list"></div>`;
  const items = tracks.map((track) => ({ track }));
  if (tracks.length) {
    $('#likes-play').onclick = () => playList(items);
    $('#likes-shuffle').onclick = () => playList(shuffled(items));
    if (mix) $('#likes-mix').onclick = () => startWave('mix');
  }
  renderTrackList($('#list'), items, { empty });
  if (!tracks.length && url === '/api/likes') $('#list').innerHTML = '<p class="empty">Здесь появятся треки с сердечком. Подключите <a href="#/sources">SoundCloud</a> — и лайки оттуда придут сами.</p>';
}
function renderHistory() {
  return requireLogin() && renderList('История', '/api/history', { empty: 'Здесь появится то, что вы слушали.' });
}

/** Играть список с позиции; когда список кончится, музыка продолжится волной. */
function playList(items, idx = 0, { startAt = 0 } = {}) {
  const start = items[idx];
  items = items.filter((item) => !item.track.drm); // треки только для приложения SoundCloud пропускаем
  if (!items.length) return;
  idx = Math.max(0, items.indexOf(start));
  if (state.mode === 'preview') leavePreview();
  invalidateQueue({ clear: true, keepFade: true });
  state.queue = state.queue.filter((i) => i.track.id !== items[idx].track.id); // добавленный в очередь не сыграет дважды
  state.mode = 'list';
  state.queue.push(...items.slice(idx + 1).map(({ track, reasons }) => ({ track, reasons })));
  playTrack(items[idx], { neutral: true, startAt });
  queueAfterStart();
}
const shuffled = (list) => {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

/** Следующая страница списка сама подгружается, когда до конца остаётся пара экранов. */
function loadNearEnd(foot, more) {
  const watcher = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) more(); }, { rootMargin: '700px' });
  return { rearm() { watcher.unobserve(foot); watcher.observe(foot); }, stop() { watcher.disconnect(); } };
}
/** Список с подгрузкой страниц: поиск, лайки, треки профиля. load(cursor) → { tracks, next } */
async function pagedList(container, load, { empty = 'Ничего не нашлось.', head = true, menu = null, tools = '' } = {}) {
  const items = [];
  let cursor = null;
  let loading = false;
  const bar = document.createElement('div');
  bar.className = 'row list-head';
  const list = document.createElement('div');
  const foot = document.createElement('div');
  foot.className = 'list-foot';
  container.replaceChildren(bar, list, foot);
  const near = loadNearEnd(foot, () => { if (cursor !== null && !loading && !foot.dataset.failed && items.length < 1000) void more(); });
  async function more() {
    if (loading) return;
    loading = true;
    delete foot.dataset.failed;
    foot.innerHTML = '<p class="muted">Загрузка…</p>';
    try {
      const data = await load(cursor);
      const known = new Set(items.map((i) => i.track.id));
      const from = items.length;
      items.push(...data.tracks.filter((t) => !known.has(t.id)).map((track) => ({ track })));
      cursor = data.next ?? null;
      if (!appendRows(list, items, from) && items.length) renderTrackList(list, items, { menu });
      bar.innerHTML = (head && items.length > 1 ? `<button class="primary" data-all>${icon('play', 16)} Слушать</button>
        <button class="ghost" data-shuffle>${icon('shuffle', 16)} Вперемешку</button>` : '') + (items.length ? tools : '');
      foot.innerHTML = cursor !== null ? '<button class="ghost" data-more>Показать ещё</button>'
        : items.length ? '' : `<p class="muted">${esc(empty)}</p>`;
      if (cursor !== null) near.rearm(); else near.stop();
    } catch (e) {
      foot.dataset.failed = '1';
      foot.innerHTML = `<p class="muted">${esc(e.message)}</p><button class="ghost" data-more>Повторить</button>`;
    } finally { loading = false; }
  }
  bar.onclick = (e) => {
    if (e.target.closest('[data-all]')) playList(items);
    if (e.target.closest('[data-shuffle]')) playList(shuffled(items));
  };
  foot.onclick = (e) => { if (e.target.closest('[data-more]')) void more(); };
  await more();
  return items;
}

// Плитки: плейлисты и артисты
const people = (n) => plural(n, 'подписчик', 'подписчика', 'подписчиков');
function plural(n, one, few, many) {
  const tens = n % 100, unit = n % 10;
  return `${plays(n)} ${n >= 1000 || (tens > 10 && tens < 20) || unit === 0 || unit > 4 ? many : unit === 1 ? one : few}`;
}
const tracksCount = (n) => plural(n, 'трек', 'трека', 'треков');
const tile = ({ href, art, title, note, round = false, fallback = 'list' }) => `
  <a class="tile ${round ? 'round' : ''}" href="${href}">
    <span class="tile-art" data-fallback="${fallback}">${art ? `<img src="${esc(art)}" alt="" loading="lazy">` : icon(fallback, 28)}</span>
    <span class="tile-title">${esc(title)}</span><span class="muted">${esc(note)}</span></a>`;
const playlistTile = (p) => tile({ href: '#/playlist/' + encodeURIComponent(p.id), art: p.artwork, title: p.title, note: tracksCount(p.count) + (p.artist ? ` · ${p.artist}` : '') });
const artistTile = (a) => tile({ href: '#/artist/' + encodeURIComponent(a.slug), art: a.avatar, title: a.name, note: people(a.followers), round: true, fallback: 'user' });
/** Плитки с подгрузкой. load(cursor) → { items, next } */
async function pagedTiles(container, load, draw, empty) {
  const grid = document.createElement('div');
  grid.className = 'grid';
  const foot = document.createElement('div');
  foot.className = 'list-foot';
  container.replaceChildren(grid, foot);
  let cursor = null;
  let loading = false;
  const near = loadNearEnd(foot, () => { if (cursor !== null && !loading && !foot.dataset.failed) void more(); });
  async function more() {
    if (loading) return;
    loading = true;
    delete foot.dataset.failed;
    foot.innerHTML = '<p class="muted">Загрузка…</p>';
    try {
      const { items, next = null } = await load(cursor);
      cursor = next;
      grid.insertAdjacentHTML('beforeend', items.map(draw).join(''));
      foot.innerHTML = cursor !== null || grid.children.length ? '' : `<p class="muted">${esc(empty)}</p>`;
      if (cursor !== null) near.rearm(); else near.stop();
    } catch (e) {
      foot.dataset.failed = '1';
      foot.innerHTML = `<p class="muted">${esc(e.message)}</p><button class="ghost" data-more>Повторить</button>`;
    } finally { loading = false; }
  }
  foot.onclick = (e) => { if (e.target.closest('[data-more]')) void more(); };
  await more();
}
/** Вкладки страницы: tabs — { ключ: [название, показать(контейнер)] }. */
async function tabs(root, options, first) {
  root.innerHTML = `<div class="tabs" role="tablist">${Object.entries(options).map(([key, [title]]) => `<button data-tab="${key}" role="tab">${title}</button>`).join('')}</div><div class="tab-body"></div>`;
  const show = async (key) => {
    for (const b of root.querySelectorAll('[data-tab]')) {
      b.classList.toggle('on', b.dataset.tab === key);
      b.setAttribute('aria-selected', String(b.dataset.tab === key));
    }
    // у каждой вкладки свой контейнер: запоздавший ответ прежней не попадёт в новую
    const body = document.createElement('div');
    $('.tab-body', root).replaceChildren(body);
    await options[key][1](body);
  };
  $('.tabs', root).onclick = (e) => { const b = e.target.closest('[data-tab]'); if (b && !b.classList.contains('on')) void show(b.dataset.tab); };
  await show(first ?? Object.keys(options)[0]);
}

// ---------- SoundCloud: поиск, ссылки, профиль, плейлисты — всё играет в плеере NEYAMI ----------
function pauseMain() { cancelMix(); audio.pause(); }

async function renderSearch(q) {
  const link = scLink(q);
  if (link) return renderOpen(link);
  if (!requireLogin()) return;
  const enc = encodeURIComponent(q);
  view.innerHTML = `<h1>${esc(q)}</h1><p class="lead">Поиск по SoundCloud</p><div id="sc-results"></div>`;
  const find = (kind, key) => async (offset) => {
    const data = await api(`/api/sc/search?q=${enc}&kind=${kind}&offset=${offset ?? 0}`);
    return { ...data, items: data[key] };
  };
  await tabs($('#sc-results'), {
    tracks: ['Треки', async (body) => {
      body.innerHTML = '<div></div><section></section>';
      const [found, local] = body.children;
      api('/api/tracks?q=' + enc).then(({ tracks }) => {
        if (!tracks.length) return;
        local.innerHTML = '<h2>В ваших треках</h2><div></div>';
        renderTrackList(local.lastElementChild, tracks.map((track) => ({ track })));
      }).catch(() => {});
      await pagedList(found, find('tracks', 'tracks'), { empty: 'SoundCloud ничего не нашёл. Попробуйте иначе написать название.' });
    }],
    users: ['Артисты', (body) => pagedTiles(body, find('users', 'users'), artistTile, 'Таких артистов не нашлось.')],
    playlists: ['Плейлисты', (body) => pagedTiles(body, find('playlists', 'playlists'), playlistTile, 'Таких плейлистов не нашлось.')],
  });
}

async function renderOpen(link, { returning = false } = {}) {
  const asked = openedByUser === location.hash;
  openedByUser = null;
  if (!requireLogin()) return;
  const route = location.hash;
  const data = await api('/api/sc/open', { method: 'POST', body: { url: link } });
  if (route !== location.hash) return;
  if (data.kind === 'user' && data.slug) {
    lastPage = null; // «Назад» ведёт туда, откуда открыли ссылку
    return location.replace('#/artist/' + encodeURIComponent(data.slug));
  }
  const items = data.tracks.map((track) => ({ track }));
  view.innerHTML = `<p class="eyebrow">${data.kind === 'track' ? 'Трек' : 'Плейлист'} · SoundCloud</p><h1>${esc(data.title)}</h1><div id="open-list"></div>`;
  if (!items.length) { $('#open-list').innerHTML = '<p class="empty">Здесь нет доступных треков.</p>'; return; }
  await showCollection($('#open-list'), data.title, data.tracks, { copy: data.kind === 'playlist' });
  if (data.kind !== 'track') return;
  if (items[0].track.drm) toast('Этот трек правообладатель разрешает слушать только в приложении SoundCloud');
  // вставили ссылку на один трек — значит, хотят его услышать; дальше продолжит волна
  else if (asked && !returning) playList(items);
}
/** Готовый список треков; copy — с кнопкой «Сохранить к себе». */
async function showCollection(container, title, tracks, { copy = false, empty } = {}) {
  await pagedList(container, async () => ({ tracks, next: null }), { empty,
    tools: copy ? `<button class="ghost" data-copy>${icon('plus', 16)} В мои плейлисты</button>` : '' });
  container.addEventListener('click', async (e) => {
    const button = e.target.closest('[data-copy]');
    if (!button) return;
    button.disabled = true;
    const playlist = await createPlaylist(title.slice(0, 100), tracks.slice(0, 1000).map((t) => t.id));
    button.disabled = false;
    if (playlist) location.hash = '#/list/' + playlist.id;
  });
}

async function renderPlaylist(id) {
  if (!requireLogin()) return;
  const route = location.hash;
  const { playlist, tracks } = await api('/api/sc/playlists/' + encodeURIComponent(id));
  if (route !== location.hash) return;
  view.innerHTML = `<p class="eyebrow">Плейлист${playlist.artist ? ' · ' + esc(playlist.artist) : ''}</p><h1>${esc(playlist.title)}</h1><div id="pl-list"></div>`;
  await showCollection($('#pl-list'), playlist.title, tracks, { copy: true, empty: 'В плейлисте нет доступных треков.' });
}

async function renderArtist(slug) {
  if (!requireLogin()) return;
  const route = location.hash;
  const { artist } = await api('/api/sc/artist/' + encodeURIComponent(slug));
  if (route !== location.hash) return;
  view.innerHTML = `<header class="artist">
      <span class="tile-art" data-fallback="user">${artist.avatar ? `<img src="${esc(artist.avatar)}" alt="">` : icon('user', 28)}</span>
      <div><h1>${esc(artist.name)}</h1><p class="muted">${people(artist.followers)} · ${tracksCount(artist.tracks)} ·
        <a href="https://soundcloud.com/${encodeURIComponent(artist.slug)}" target="_blank" rel="noopener noreferrer">на SoundCloud</a></p></div>
    </header><div id="artist-body"></div>`;
  const part = (section) => (body) => pagedList(body, (next) => api(`/api/sc/artist/${artist.id}/${section}` + (next ? '?next=' + encodeURIComponent(next) : '')),
    { empty: 'Открытых треков нет.' });
  await tabs($('#artist-body'), {
    top: ['Популярное', part('top')],
    tracks: ['Новое', part('tracks')],
    playlists: ['Плейлисты', (body) => pagedTiles(body, async () => ({ items: (await api(`/api/sc/artist/${artist.id}/playlists`)).playlists }), playlistTile, 'Открытых плейлистов нет.')],
  });
}

async function renderSimilar(id) {
  if (!requireLogin()) return;
  const route = location.hash;
  const { track, tracks } = await api(`/api/tracks/${Number(id)}/similar`);
  if (route !== location.hash) return;
  view.innerHTML = `<p class="eyebrow">Похожие треки</p><h1>${esc(track.title)}</h1><p class="lead">${esc(track.artist.username)}</p><div id="similar-list"></div>`;
  await showCollection($('#similar-list'), `Похоже на ${track.title}`, tracks, { copy: true, empty: 'SoundCloud не знает похожих треков.' });
}

async function renderTag(tag) {
  if (!requireLogin()) return;
  view.innerHTML = `<h1>#${esc(tag)}</h1><p class="lead">Популярное на SoundCloud с этим тегом</p><div id="tag-list"></div>`;
  await pagedList($('#tag-list'), (offset) => api(`/api/sc/tag/${encodeURIComponent(tag)}?offset=${offset ?? 0}`), { empty: 'С этим тегом ничего не нашлось.' });
}

// ---------- Свои плейлисты ----------
async function renderLists() {
  if (!requireLogin()) return;
  const route = location.hash;
  const { playlists } = await api('/api/playlists');
  if (route !== location.hash) return;
  view.innerHTML = `<h1>Плейлисты</h1>
    <div class="row list-head"><button class="primary" id="list-new">${icon('plus', 16)} Новый плейлист</button></div>
    ${playlists.length ? `<div class="grid">${playlists.map((p) => tile({ href: '#/list/' + p.id, art: p.artwork, title: p.title, note: tracksCount(p.count) })).join('')}</div>`
    : '<p class="empty">Соберите свой плейлист: нажмите «…» у любого трека и выберите «Добавить в плейлист». Плейлисты из SoundCloud можно сохранить сюда целиком.</p>'}`;
  $('#list-new').onclick = async () => {
    const title = await askText({ title: 'Новый плейлист', placeholder: 'Например, «В дорогу»', ok: 'Создать' });
    const playlist = title && await createPlaylist(title);
    if (playlist) location.hash = '#/list/' + playlist.id;
  };
}

async function renderOwnList(id) {
  if (!requireLogin()) return;
  const route = location.hash;
  const base = '/api/playlists/' + encodeURIComponent(id);
  const { playlist, tracks } = await api(base);
  if (route !== location.hash) return;
  const again = () => { if (location.hash === route) return renderOwnList(id); };
  const save = async (path, options) => {
    try { await api(base + path, options); await again(); return true; }
    catch (e) { toast(e.message); return false; }
  };
  const move = (from, to) => {
    const ids = tracks.map((t) => t.id);
    ids.splice(to, 0, ...ids.splice(from, 1));
    return save('/order', { method: 'PUT', body: { track_ids: ids } });
  };
  const seconds = tracks.reduce((sum, t) => sum + (t.duration || 0), 0);
  view.innerHTML = `<p class="eyebrow">Плейлист</p><h1>${esc(playlist.title)}</h1>
    <p class="lead">${tracksCount(tracks.length)}${seconds ? ` · ${seconds >= 3600 ? `${Math.floor(seconds / 3600)} ч ` : ''}${Math.round(seconds % 3600 / 60)} мин` : ''}</p>
    <div class="row list-head">
      ${tracks.length ? `<button class="primary" data-do="play">${icon('play', 16)} Слушать</button><button class="ghost" data-do="shuffle">${icon('shuffle', 16)} Вперемешку</button>` : ''}
      <button class="ghost" data-do="more" aria-haspopup="menu">${icon('dots', 18)} Ещё</button></div>
    <div id="own-list"></div>`;
  const items = tracks.map((track) => ({ track }));
  renderTrackList($('#own-list'), items, {
    empty: 'Здесь пока пусто. Нажмите «…» у любого трека и выберите «Добавить в плейлист».',
    menu: (track, idx) => [
      { label: 'Убрать из плейлиста', icon: 'x', act: () => save(`/tracks/${track.id}`, { method: 'DELETE' }) },
      ...(idx > 0 ? [{ label: 'Выше', icon: 'up', act: () => move(idx, idx - 1) }] : []),
      ...(idx < tracks.length - 1 ? [{ label: 'Ниже', icon: 'down', act: () => move(idx, idx + 1) }] : []),
    ],
  });
  $('.list-head').onclick = (e) => {
    const button = e.target.closest('[data-do]');
    if (!button) return;
    if (button.dataset.do === 'play') return playList(items);
    if (button.dataset.do === 'shuffle') return playList(shuffled(items));
    const missing = tracks.filter((t) => !t.drm && !saved.has(t.version));
    openMenu(button, [
      { label: 'Переименовать', icon: 'edit', act: async () => {
        const title = await askText({ title: 'Название плейлиста', value: playlist.title, ok: 'Сохранить' });
        if (title && title !== playlist.title) await save('', { method: 'PATCH', body: { title } });
      } },
      ...(offlineReady && missing.length ? [{ label: 'Сохранить всё на устройстве', icon: 'download', act: () => keepAll(missing) }] : []),
      { label: 'Удалить плейлист', icon: 'trash', danger: true, act: async () => {
        if (!await confirmBox({ title: `Удалить «${playlist.title}»?`, text: 'Сами треки и лайки останутся.', ok: 'Удалить' })) return;
        try { await api(base, { method: 'DELETE' }); } catch (err) { return toast(err.message); }
        toast('Плейлист удалён');
        if (location.hash === route) { lastPage = null; location.replace('#/lists'); }
      } },
    ]);
  };
}
/** Сохраняет треки на устройство по одному: SoundCloud не любит, когда качают пачкой. */
async function keepAll(tracks) {
  let done = 0;
  let failed = 0;
  for (const track of tracks) {
    toast(`Сохраняю на устройстве: ${done + failed + 1} из ${tracks.length}`);
    try {
      if (!saved.has(track.version)) await toggleSaved({ ...track, my_reaction: reactionOf(track) });
      done++;
      syncRows();
    } catch (error) {
      if (error.name === 'QuotaExceededError') { toast(`Место на устройстве закончилось. Сохранено треков: ${done}`); return; }
      failed++;
    }
  }
  toast(failed ? `Сохранено ${done} из ${tracks.length}. Остальные SoundCloud не отдал.` : `Готово: ${tracksCount(done)} на устройстве`);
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
    if (!await confirmBox({ title: 'Отключить профиль SoundCloud?', text: 'Уже перенесённые лайки останутся в «Мне нравится».', ok: 'Отключить' })) return;
    await api('/api/sc/profile', { method: 'DELETE' }).catch((err) => toast(err.message));
    if (location.hash === route) await renderSoundCloud();
  };
  const part = (key, empty) => (body) => pagedList(body, (next) => api(`/api/sc/library/${key}` + (next ? '?next=' + encodeURIComponent(next) : '')), { empty });
  await tabs($('#sc-tab'), {
    likes: ['Лайки', part('likes', 'Лайков пока нет или они скрыты настройками приватности.')],
    playlists: ['Плейлисты', (body) => pagedTiles(body, async () => ({ items: (await api('/api/sc/library/playlists')).playlists }), playlistTile, 'Открытых плейлистов нет.')],
    tracks: ['Треки', part('tracks', 'Своих треков нет.')],
  });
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

const DEFAULT_GENRES = ['electronic', 'house', 'lofi', 'hip-hop', 'indie'];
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
  const { settings, likes, material } = await api('/api/wave/settings');
  if (route !== location.hash || !state.me) return;
  const s = state.settings = { ...settings, ...pendingSettings };
  state.likes = likes ?? 0;
  const empty = !state.cur && !state.queue.length && (!material || nothingFor === state.me.id);
  view.innerHTML = `
    <section class="hero">
      ${artwork}
      <h1>Моя волна</h1>
      ${empty ? `<p class="lead">Выберите, с чего начать, или просто включите — волна подстроится по ходу.</p>
        <div class="row genres-go"><button class="primary wave-btn" id="genres-start">${icon('play', 18)}<span>Включить</span></button></div>
        <div class="chips genres" id="genres">${GENRES.map(([tag, title]) => `<button type="button" class="chip" data-tag="${tag}" aria-pressed="false">${title}</button>`).join('')}</div>
        <p class="muted small">Есть профиль SoundCloud? <a href="#/sources">Подключите его</a> — волна возьмёт ваши лайки.</p>`
      : `<div class="row wave-actions">
          <button class="primary wave-btn" id="wave-start"></button>
          <button class="wave-mix" id="mix-start"></button>
        </div>`}
      <div id="context-line" class="ctx-line"></div>
    </section>
    ${empty ? '' : `
    <h2 id="queue-title">Дальше</h2>
    <div id="queue"></div>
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
      <p class="muted small">Плавный переход между жанрами и ручные правки — на странице <a href="#/taste">«Мой вкус»</a>.</p>
    </section>
    </details>`}`;

  if (empty) {
    const box = $('#genres');
    const go = $('#genres-start');
    const label = () => {
      const n = box.querySelectorAll('[aria-pressed=true]').length;
      go.querySelector('span').textContent = n ? 'Начать волну' : 'Включить';
    };
    box.onclick = (e) => {
      const chip = e.target.closest('[data-tag]');
      if (!chip) return;
      chip.setAttribute('aria-pressed', String(chip.getAttribute('aria-pressed') !== 'true'));
      label();
    };
    go.onclick = async () => {
      const picked = [...box.querySelectorAll('[aria-pressed=true]')].map((b) => b.dataset.tag);
      go.disabled = true;
      go.querySelector('span').textContent = 'Подбираю треки…';
      try {
        await api('/api/sc/start', { method: 'POST', body: { tags: picked.length ? picked : DEFAULT_GENRES } });
        state.profile = null;
        nothingFor = null;
        void startWave();
        if (location.hash === route) await renderWave();
      } catch (e) {
        toast(e.message);
        go.disabled = false;
        label();
      }
    };
    return;
  }
  $('#wave-start').onclick = () => {
    if ((isWave() || state.mode === 'bridge') && state.cur) togglePlayback();
    else if (isWave() && state.queue.length) void next({ starting: true }); // треки уже подобраны и видны ниже
    else void startWave(state.mode === 'mix' ? 'mix' : 'wave');
  };
  $('#mix-start').onclick = () => startWave(state.mode === 'mix' ? 'wave' : 'mix');
  $('#discovery').oninput = (e) => saveSettings({ discovery: e.target.value / 100 });
  $('#underground').oninput = (e) => saveSettings({ underground: e.target.value / 100 });
  updateWaveButtons();
  renderQueue();
  if (state.profile) renderProfileChips();
  if (!state.mode) await warmWave(route);
  else if (!state.profile) {
    api(`/api/wave?count=1&tz=${TZ}`).then((d) => { state.profile = d.profile; renderProfileChips(); }).catch(() => {});
  }
}
/** Подбирает волну заранее: видно, что будет играть, и «Слушать» срабатывает сразу. Само ничего не включается. */
let nothingFor = null; // профиль, для которого волне пока не из чего выбирать
async function warmWave(route) {
  state.mode = 'wave';
  await refillWave();
  if (state.queue.length || state.cur || state.refillError || !isWave()) return;
  state.mode = null;
  nothingFor = state.me?.id ?? null;
  if (location.hash === route) await renderWave();
}

/** Главная кнопка волны: «Слушать», а когда волна уже играет — пауза и продолжение. */
function updateWaveButtons() {
  const main = $('#wave-start');
  const mix = $('#mix-start');
  if (!main || !mix) return;
  const active = (isWave() || state.mode === 'bridge') && state.cur;
  const playing = active && !audio.paused;
  main.innerHTML = `${icon(playing ? 'pause' : 'play', 18)}<span>${playing ? 'Пауза' : active ? 'Продолжить' : 'Слушать'}</span>`;
  const toWave = state.mode === 'mix';
  mix.innerHTML = toWave ? `${icon('wave', 17)} Обычная волна` : `${icon('heart', 17)} Микс из лайков`;
  mix.hidden = !toWave && (state.likes ?? 0) < 3;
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
    ? `Переход #${state.bridge.from} → #${state.bridge.to}` : 'Дальше';
  if (!state.queue.length) {
    el.innerHTML = `<p class="muted">${state.exhausted ? 'Больше подходящих треков нет.' : state.refillError ? esc(state.refillError)
      : isWave() || state.refill ? 'Подбираю…' : 'Нажмите «Слушать», и волна подберёт музыку.'}</p>`;
    return;
  }
  renderTrackList(el, [...state.queue], { onPlay: jumpQueue });
}

async function startBridge() {
  const from = $('#b-from').value.trim().replace(/^#/, '');
  const to = $('#b-to').value.trim().replace(/^#/, '');
  const length = Number($('#b-len').value);
  if (!from || !to) return toast('Укажите, откуда и куда перейти');
  try {
    const data = await api(`/api/wave/bridge?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&length=${length}&tz=${TZ}`);
    if (!data.items.length) return toast('Не нашёл треков с такими жанрами');
    toast(`Играет переход #${from} → #${to}: ${data.items.length} треков, потом волна`);
    invalidateQueue({ clear: true });
    state.bridge = { from, to, length };
    state.mode = 'bridge';
    state.queue.push(...data.items);
    next();
  } catch (e) { toast(e.message); }
}

// ---------- Открытия: быстрые пробы по 15 секунд ----------
const PREVIEW_SEC = 15;
const preview = { items: [], timer: null, item: null, before: null, run: 0 };

/** Убирает всё, что относится к пробам. → что играло до них */
function endPreview() {
  clearInterval(preview.timer);
  const { before } = preview;
  Object.assign(preview, { timer: null, item: null, before: null });
  preview.run++; // ответ сервера, который ещё в пути, уже не нужен
  document.removeEventListener('keydown', previewKeys);
  return before;
}
/** Во время проб включили обычный трек: пробы закончены, музыка остаётся. */
function leavePreview() {
  const before = endPreview();
  state.mode = before?.mode ?? 'wave';
  if (before) state.history.push(before.item);
  if ($('#quick')) showQuickStart($('#quick'), { again: true });
}
function stopPreview() {
  const before = endPreview();
  if (state.mode === 'preview') {
    flushListen();
    audio.pause();
    state.cur = null;
    // возвращаем то, что играло до проб, — на паузе и с того же места
    state.mode = before?.mode ?? (state.queue.length ? 'wave' : null);
    if (before) park(before.item, before.sec);
    else { renderPlayer(); syncRows(); }
    queueChanged();
  }
}

async function renderQuick() {
  if (!requireLogin()) return;
  view.innerHTML = `
    <h1>Открытия</h1>
    <p class="lead">Быстрое знакомство с новой музыкой.</p>
    <div class="card quick" id="quick"><p class="muted">Подбираю…</p></div>
    <p class="keys">← не моё · → нравится · пробел — пауза · ↓ слушать целиком</p>
    <p class="keys touch-only">Свайп вправо — нравится, влево — не моё</p>`;
  preview.items = [];
  showQuickStart($('#quick'));
}
function showQuickStart(box, { again = false } = {}) {
  box.onclick = box.ontouchstart = box.ontouchend = null;
  // ничего не включаем, пока человек сам не нажмёт «Начать»
  const playing = !again && state.cur && !audio.paused && state.mode !== 'preview';
  box.innerHTML = `<p>${playing ? `Сейчас играет «${esc(state.cur.track.title)}». Пробы её остановят.`
    : 'Каждый трек играет 15 секунд с самого яркого места, потом включается следующий. Отмечайте, что нравится, — волна это запомнит.'}</p>
    <div class="row center"><button class="primary" id="quick-go">${icon('play', 16)} Начать</button></div>`;
  $('#quick-go').onclick = () => {
    preview.before = state.cur && state.mode !== 'preview'
      ? { mode: state.mode, item: { track: state.cur.track, reasons: state.cur.reasons }, sec: position() } : null;
    writeSession(); // вернёмся к этому и после перезапуска
    box.innerHTML = '<p class="muted">Подбираю…</p>';
    document.addEventListener('keydown', previewKeys);
    void previewNext();
  };
}

async function previewNext(outcome) {
  const { run } = preview;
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
    if (run !== preview.run) return; // человек уже ушёл со страницы
    data.items.forEach((i) => state.seen.add(i.track.id));
    preview.items = data.items;
  }
  const box = $('#quick');
  if (!box) return;
  const item = (preview.item = preview.items.shift());
  if (!item) {
    stopPreview();
    box.innerHTML = '<p>Новых проб пока нет. Послушайте <a href="#/wave">волну</a> или поставьте пару лайков, и они появятся.</p>';
    return;
  }
  state.mode = 'preview';
  const t = item.track;
  box.innerHTML = `
    <div class="q-title">${esc(t.title)} ${t.explicit ? '<span class="badge">18+</span>' : ''}</div>
    <div class="q-artist"><a href="${artistHref(t)}">${esc(t.artist.username)}</a></div>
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
  // Считаем реально прозвучавшие секунды, а не разницу позиций: трек из SoundCloud может начать
  // играть с нуля и только потом перемотаться к лучшему моменту — такой скачок не должен «съесть» 15 секунд.
  const deck = audio;
  let heard = 0;
  let last = null;
  preview.timer = setInterval(() => {
    if (audio !== deck || preview.item !== item) return;
    if (deck.ended) return previewNext('preview_complete');
    if (deck.paused || deck.seeking || deck.readyState < 3) { last = null; return; }
    const t = deck.currentTime;
    if (last !== null && t > last && t - last < 1) heard += t - last;
    last = t;
    const bar = $('#q-bar');
    if (bar) bar.style.width = `${Math.min(100, (heard / PREVIEW_SEC) * 100)}%`;
    if (heard >= PREVIEW_SEC) previewNext('preview_complete');
  }, 200);
}

async function previewAction(act) {
  const item = preview.item;
  if (!item) return;
  if (act === 'no') previewNext('preview_skip');
  else if (act === 'yes') {
    if (await react(item.track, 1)) toast('Добавлено в «Мне нравится»');
    if (preview.item === item) previewNext('preview_complete');
  } else if (act === 'full') {
    clearInterval(preview.timer);
    document.removeEventListener('keydown', previewKeys);
    state.cur.preview = false; // дальше это обычное прослушивание
    invalidateQueue({ clear: true });
    state.mode = 'wave';
    state.queue.push(...preview.items);
    preview.item = preview.before = null;
    announcePlay();
    queueAfterStart();
    location.hash = '#/wave';
  }
}

function previewKeys(e) {
  if (busyWithUi() || e.altKey || e.ctrlKey || e.metaKey || e.target.matches?.('input, textarea')) return;
  const map = { ArrowLeft: 'no', ArrowRight: 'yes', ArrowDown: 'full' };
  if (map[e.key]) { e.preventDefault(); if (!e.repeat) previewAction(map[e.key]); }
  if (e.key === ' ') { e.preventDefault(); if (!e.repeat) togglePlayback(); }
}

// ---------- Мой вкус ----------
async function renderTaste() {
  if (!requireLogin()) return;
  const route = location.hash;
  const [{ profile, overrides, settings }, { tags }] = await Promise.all([api(`/api/taste?tz=${TZ}`), api('/api/tags')]);
  if (route !== location.hash) return;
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

    <h2>Переход между жанрами</h2>
    <div class="card bridge">
      <p class="muted">Волна плавно уведёт от одного жанра к другому, например от спокойного lofi к techno, а потом продолжит как обычно.</p>
      <div class="row">
        <input type="text" id="b-from" list="tags" placeholder="от, напр. lofi" aria-label="Откуда" value="${esc(state.bridge?.from ?? '')}">
        <span class="muted">→</span>
        <input type="text" id="b-to" list="tags" placeholder="к, напр. techno" aria-label="Куда" value="${esc(state.bridge?.to ?? '')}">
        <select id="b-len" aria-label="Сколько треков">${[5, 8, 12, 20].map((n) => `<option value="${n}" ${n === (state.bridge?.length ?? 8) ? 'selected' : ''}>${n} треков</option>`).join('')}</select>
        <button id="b-go" class="primary">${icon('play', 16)} Включить</button>
      </div>
      <datalist id="tags">${tags.map((t) => `<option value="${esc(t.tag)}">${t.count}</option>`).join('')}</datalist>
    </div>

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
    if (location.hash === route) await renderTaste().catch((e) => toast(e.message));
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
      try { await api(`/api/taste/tracks/${el.dataset.forget}`, { method: 'DELETE' }); }
      catch (err) { return toast(err.message); }
      toast('Забыто: волна больше на него не опирается, лайк остался');
      state.profile = null;
      if (location.hash === route) await renderTaste().catch((err) => toast(err.message));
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
  $('#b-go').onclick = startBridge;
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
  const route = location.hash;
  const { user, tracks } = await api(`/api/users/${encodeURIComponent(name)}`);
  if (route !== location.hash) return;
  const isMe = state.me?.id === user.id;
  view.innerHTML = `
    <h1>${esc(user.username)}</h1>
    <p class="lead">${people(user.followers)} · ${tracksCount(tracks.length)}${user.bio ? ` · ${esc(user.bio)}` : ''}</p>
    ${!isMe && state.me ? `<button id="follow" class="${user.following ? '' : 'primary'}">${user.following ? 'Вы подписаны' : 'Подписаться'}</button>` : ''}
    ${isMe ? `<button id="profile-logout">${icon('logout', 16)} Выйти из профиля</button>` : ''}
    <h2>Треки</h2><div id="list"></div>`;
  renderTrackList($('#list'), tracks.map((track) => ({ track })));
  $('#profile-logout')?.addEventListener('click', logout);
  $('#follow')?.addEventListener('click', async () => {
    try {
      await api(`/api/users/${encodeURIComponent(name)}/follow`, { method: 'POST', body: { follow: !user.following } });
      if (location.hash === route) await renderProfile(name);
    } catch (e) { toast(e.message); }
  });
}

// ---------- Загрузка ----------
/**
 * Анализ звука прямо в браузере: длительность и «энергетический пик» —
 * место, где громкость резко растёт (обычно дроп или припев).
 * Это стартовая догадка, пока слушатели не покажут настоящий лучший момент.
 */
/** Длительность по заголовку файла, без распаковки звука. */
function mediaDuration(file) {
  return new Promise((resolve) => {
    const probe = new Audio();
    const url = URL.createObjectURL(file);
    const done = (value) => { URL.revokeObjectURL(url); probe.removeAttribute('src'); resolve(value); };
    probe.preload = 'metadata';
    probe.onloadedmetadata = () => done(Number.isFinite(probe.duration) ? probe.duration : null);
    probe.onerror = () => done(null);
    setTimeout(() => done(null), 15_000);
    probe.src = url;
  });
}
async function analyzeAudio(file) {
  const seconds = await mediaDuration(file);
  if (seconds > MAX_ANALYSIS) return { duration: seconds, peak: null, features: null };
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
      <label>Имя<input type="text" name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required maxlength="32" placeholder="От 3 символов"></label>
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
  $('#logout').onclick = logout;
}
async function logout() {
  if (!await confirmBox({ title: 'Выйти из профиля?', text: 'Музыка остановится. Лайки и плейлисты сохранятся.', ok: 'Выйти' })) return;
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
  Object.assign(state, { me: null, cur: null, queue: [], history: [], mode: null, bridge: null, settings: null, profile: null });
  forgetPages();
  setSleep(null);
  stopTails();
  releaseIdle(audio);
  renderPlayer();
  renderAccount();
  if (location.hash === '#/wave') void router();
  else location.hash = '#/wave';
}
/** Другой человек — чужие страницы, оценки и очередь не показываем. */
function forgetPages() {
  pages.clear();
  scrolls.clear();
  reactions.clear();
  state.seen.clear();
  try { localStorage.removeItem(SESSION_KEY); } catch { /* private browser */ }
}

let openedByUser = null; // ссылка, которую только что вставили: лишь она включает трек сама
function goSearch(text) {
  const q = String(text ?? '').trim();
  if (!q) return;
  const link = scLink(q);
  const target = link ? '#/open/' + encodeURIComponent(link)
    : q.startsWith('#') ? `#/tag/${encodeURIComponent(q.slice(1))}` : `#/search/${encodeURIComponent(q)}`;
  openedByUser = link ? target : null;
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
  writeSession();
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
let connected = false;
let wanted = null; // куда вернуться, когда появится связь
let retryTimer = null;
/** Сервер перестал отвечать посреди работы: показываем это и ждём, когда он вернётся. */
function lostConnection() {
  if (!connected) return;
  connected = false;
  $('#offline').classList.remove('hidden');
  retryTimer = setTimeout(boot, 5000);
}
async function boot() {
  clearTimeout(retryTimer);
  const before = state.me?.id;
  try {
    const { user, local, version } = await api('/api/me');
    state.me = user ?? null;
    localAvailable = Boolean(local);
    $('#version').textContent = version ? `NEYAMI ${version}` : '';
    let manual = false;
    try { manual = localStorage.getItem('neyami.manual') === '1'; } catch { /* private browser */ }
    if (!state.me && localAvailable && !manual) await enterLocal().catch(() => {});
  } catch {
    $('#offline').classList.remove('hidden');
    if (!booted) {
      booted = true;
      wanted = location.hash || '#/wave';
      renderAccount();
      if (location.hash === '#/saved') void router();
      else location.replace('#/saved');
    }
    retryTimer = setTimeout(boot, 5000);
    return;
  }
  $('#offline').classList.add('hidden');
  connected = true;
  const first = !booted;
  booted = true;
  renderAccount();
  if (first || wanted) await restoreSession();
  const target = wanted;
  wanted = null;
  if (target && target !== '#/saved' && location.hash === '#/saved') { lastPage = null; location.replace(target); }
  // связь вернулась — открытую страницу не дёргаем, если с ней всё в порядке
  else if (first || shown?.failed || state.me?.id !== before) await router();
}
window.addEventListener('online', () => { if (!connected) void boot(); });
hydrateIcons();
if (offlineReady) await savedTracks().catch(() => {});
boot();
