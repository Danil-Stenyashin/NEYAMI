// «Продолжить с того же места»: что играло, позиция и очередь переживают перезапуск.
// Хранятся только номера треков — сами треки каждый раз приходят с сервера свежими.
export const SESSION_KEY = 'neyami.session';
const MODES = new Set(['wave', 'mix', 'bridge', 'list']);
const MAX_QUEUE = 100;
const MAX_HISTORY = 30;

const texts = (list) => (Array.isArray(list) ? list.filter((x) => typeof x === 'string').slice(0, 3) : []);
const validId = (x) => Number.isSafeInteger(x) && x > 0;

export function packSession({ user, mode, bridge = null, current, position = 0, queue = [], history = [] }) {
  if (!validId(user) || !MODES.has(mode) || !validId(current?.track?.id)) return null;
  return JSON.stringify({
    user, mode, bridge: mode === 'bridge' ? bridge : null,
    current: { id: current.track.id, reasons: texts(current.reasons), position: Math.max(0, Math.round((Number(position) || 0) * 10) / 10) },
    queue: queue.slice(0, MAX_QUEUE).map((i) => ({ id: i.track.id, reasons: texts(i.reasons), ...(i.manual ? { manual: true } : {}) })),
    history: history.slice(-MAX_HISTORY).map((i) => i.track.id),
  });
}

/** Читает сохранённое. null — если его нет, оно испорчено или принадлежит другому профилю. */
export function parseSession(text, user) {
  let s;
  try { s = JSON.parse(text); } catch { return null; }
  if (!s || s.user !== user || !MODES.has(s.mode) || !validId(s.current?.id)) return null;
  const bridge = s.mode === 'bridge' && typeof s.bridge?.from === 'string' && typeof s.bridge?.to === 'string' ? s.bridge : null;
  return {
    mode: s.mode === 'bridge' && !bridge ? 'list' : s.mode, bridge,
    current: { id: s.current.id, reasons: texts(s.current.reasons), position: Math.max(0, Number(s.current.position) || 0) },
    queue: (Array.isArray(s.queue) ? s.queue : []).filter((i) => validId(i?.id)).slice(0, MAX_QUEUE)
      .map((i) => ({ id: i.id, reasons: texts(i.reasons), manual: i.manual === true })),
    history: (Array.isArray(s.history) ? s.history : []).filter(validId).slice(-MAX_HISTORY),
  };
}

export const sessionIds = (s) => [...new Set([s.current.id, ...s.queue.map((i) => i.id), ...s.history])];

/** Подставляет треки с сервера; исчезнувшие и доступные только в SoundCloud пропускает. */
export function fillSession(s, tracks) {
  const byId = new Map(tracks.filter((t) => !t.drm).map((t) => [t.id, t]));
  const item = ({ id, reasons = [], manual = false }) => {
    const track = byId.get(id);
    return track && { track, reasons, ...(manual ? { manual } : {}) };
  };
  return {
    current: item(s.current) ?? null, position: s.current.position,
    queue: s.queue.map(item).filter(Boolean),
    history: s.history.map((id) => item({ id })).filter(Boolean),
  };
}
