// The audio cache belongs to this browser profile, like a device download.
export const AUDIO = 'neyami-audio-v1';
export const stream = (t) => '/api/tracks/' + t.id + '/stream?v=' + t.version;
export const saved = new Set();

export async function savedTracks() {
  const cache = await caches.open(AUDIO);
  const items = [];
  for (const key of await cache.keys()) {
    const response = await cache.match(key);
    if (!response) continue;
    const track = JSON.parse(decodeURIComponent(response.headers.get('X-Track')));
    items.push({ track, bytes: Number(response.headers.get('Content-Length')) });
  }
  saved.clear();
  for (const item of items) saved.add(item.track.version);
  return items.reverse();
}

export async function toggleSaved(track) {
  const key = stream(track);
  const cache = await caches.open(AUDIO);
  if (saved.has(track.version)) {
    await cache.delete(key);
    saved.delete(track.version);
    return false;
  }
  if (!/^(\w{32}|sc\d{1,20})$/.test(track.version) || !Number.isSafeInteger(track.id)) throw new Error('Обновите список треков');
  const response = await fetch(key, { cache: 'no-store', redirect: 'error' });
  if (response.status !== 200 || !response.headers.get('Content-Type')?.startsWith('audio/')) {
    throw new Error('Аудиофайл недоступен');
  }
  const blob = await response.blob();
  // Never save per-user feedback or profile data in the shared device cache.
  const { id, version, title, artist, tags, explicit, duration, moment, source, link, artwork } = track;
  const meta = { id, version, title, artist, tags, explicit, duration, moment, source, link, artwork };
  await cache.put(key, new Response(blob, { headers: {
    'Content-Type': blob.type, 'Content-Length': String(blob.size),
    'X-Track': encodeURIComponent(JSON.stringify(meta)),
  } }));
  saved.add(track.version);
  return true;
}
