// Поддельный SoundCloud для тестов: те же адреса и формы ответов, что у api-v2, без сети.
export const CLIENT_ID = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6';

export function scTrack(id, { title = 'Track ' + id, user = 1, username = 'artist' + user, genre = 'House', tags = '',
  plays = 1000, duration = 180000, protocol = 'progressive', mime = 'audio/mpeg', snipped = false, policy = 'ALLOW' } = {}) {
  return {
    kind: 'track', id, title, genre, tag_list: tags, duration, full_duration: duration, playback_count: plays, likes_count: 10,
    created_at: '2024-05-01T10:00:00Z', policy, streamable: true, track_authorization: 'auth-' + id,
    permalink_url: `https://soundcloud.com/${username}/track-${id}`,
    artwork_url: `https://i1.sndcdn.com/artworks-${id}-large.jpg`,
    user: { id: user, username, permalink: username, avatar_url: `https://i1.sndcdn.com/avatars-${user}-large.jpg` },
    media: { transcodings: [{ url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:${id}/x/stream/${protocol}`,
      preset: 'x', snipped, format: { protocol, mime_type: mime } }] },
  };
}

/**
 * @param {object} o
 * @param {object[]} o.tracks — треки (scTrack)
 * @param {Record<number, number[]>} [o.related] — id → похожие id
 * @param {Record<number, number[]>} [o.likes] — user id → лайкнутые id
 * @param {object[]} [o.playlists] — { id, title, user, tracks: [id] }
 * @param {(track) => Buffer} [o.audio] — звук трека для progressive
 * @param {(track) => {init?: Buffer, segments: Buffer[]}} [o.hls] — сегменты для HLS
 */
export function fakeSoundCloud({ tracks = [], related = {}, likes = {}, playlists = [], audio = (t) => Buffer.from('ID3fake-' + t.id), hls = null } = {}) {
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const users = new Map(tracks.map((t) => [t.user.id, t.user]));
  const log = [];
  let validId = CLIENT_ID;
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const page = (items, limit, offset, path) => ({
    collection: items.slice(offset, offset + limit),
    next_href: offset + limit < items.length ? `https://api-v2.soundcloud.com${path}?offset=${offset + limit}&limit=${limit}` : null,
  });
  const minimal = (t) => ({ kind: 'track', id: t.id });
  const playlistJson = (p) => ({ kind: 'playlist', id: p.id, title: p.title, track_count: p.tracks.length, user: users.get(p.user),
    permalink_url: `https://soundcloud.com/${users.get(p.user)?.permalink}/sets/${p.id}`, artwork_url: null,
    tracks: p.tracks.map((id, i) => (i < 2 ? byId.get(id) : minimal(byId.get(id)))) });

  async function fetch(input) {
    const u = new URL(typeof input === 'string' ? input : input.url);
    log.push(u.href);
    if (u.origin === 'https://soundcloud.com' && u.pathname === '/') {
      return new Response(`<html><script>window.__sc_hydration = [{"hydratable":"apiClient","data":{"id":"${validId}","isExpiring":false}}];</script></html>`);
    }
    if (u.hostname === 'cf-media.sndcdn.com') {
      const t = byId.get(Number(u.pathname.slice(1).split('.')[0]));
      return t ? new Response(audio(t)) : new Response('', { status: 404 });
    }
    if (u.hostname === 'cf-hls-media.sndcdn.com') {
      const [, id, part] = u.pathname.split('/');
      const t = byId.get(Number(id));
      const media = hls(t);
      if (part === 'playlist.m3u8') {
        const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:6', ...(media.init ? ['#EXT-X-MAP:URI="init.mp4"'] : []),
          ...media.segments.flatMap((_, i) => ['#EXTINF:6.0,', `seg${i}.m4s`]), '#EXT-X-ENDLIST'];
        return new Response(lines.join('\n'));
      }
      if (part === 'init.mp4') return new Response(media.init);
      return new Response(media.segments[Number(/seg(\d+)/.exec(part)[1])]);
    }
    if (u.origin !== 'https://api-v2.soundcloud.com') return new Response('blocked', { status: 403 });
    if (u.searchParams.get('client_id') !== validId) return json({ error: 'unauthorized' }, 401);
    const limit = Number(u.searchParams.get('limit')) || 20;
    const offset = Number(u.searchParams.get('offset')) || 0;
    const p = u.pathname;
    let m;
    if (p === '/search/tracks' && u.searchParams.get('filter.genre_or_tag')) {
      const tag = u.searchParams.get('filter.genre_or_tag').toLowerCase();
      const hit = tracks.filter((t) => `${t.genre} ${t.tag_list}`.toLowerCase().includes(tag)).sort((a, b) => b.playback_count - a.playback_count);
      return json(page(hit, limit, offset, p));
    }
    if (p === '/search/users') {
      const q = u.searchParams.get('q').toLowerCase();
      return json(page([...users.values()].filter((x) => x.username.toLowerCase().includes(q)).map((x) => ({ kind: 'user', followers_count: 1200, track_count: 2, ...x })), limit, offset, p));
    }
    if (p === '/search/playlists') {
      const q = u.searchParams.get('q').toLowerCase();
      return json(page(playlists.filter((x) => x.title.toLowerCase().includes(q)).map(playlistJson), limit, offset, p));
    }
    if (p === '/search/tracks') {
      const q = u.searchParams.get('q').toLowerCase();
      return json(page(tracks.filter((t) => (t.title + ' ' + t.genre + ' ' + t.user.username).toLowerCase().includes(q)), limit, offset, p));
    }
    if (p === '/resolve') {
      const url = u.searchParams.get('url');
      const t = tracks.find((x) => x.permalink_url === url);
      if (t) return json(t);
      const pl = playlists.find((x) => playlistJson(x).permalink_url === url);
      if (pl) return json(playlistJson(pl));
      const user = [...users.values()].find((x) => 'https://soundcloud.com/' + x.permalink === url);
      if (user) return json({ kind: 'user', ...user, likes_count: (likes[user.id] ?? []).length, track_count: tracks.filter((x) => x.user.id === user.id).length });
      return json({}, 404);
    }
    if ((m = /^\/users\/(\d+)\/track_likes$/.exec(p))) {
      return json(page((likes[m[1]] ?? []).map((id, i) => ({ kind: 'like', created_at: new Date(Date.UTC(2025, 0, 30 - i)).toISOString(), track: byId.get(id) })), limit, offset, p));
    }
    if ((m = /^\/users\/(\d+)\/tracks$/.exec(p))) return json(page(tracks.filter((t) => t.user.id === Number(m[1])), limit, offset, p));
    if ((m = /^\/users\/(\d+)\/toptracks$/.exec(p))) {
      return json(page(tracks.filter((t) => t.user.id === Number(m[1])).sort((a, b) => b.playback_count - a.playback_count), limit, offset, p));
    }
    if ((m = /^\/users\/(\d+)\/playlists$/.exec(p))) return json(page(playlists.filter((x) => x.user === Number(m[1])).map(playlistJson), limit, offset, p));
    if ((m = /^\/users\/(\d+)\/likes$/.exec(p))) return json(page([], limit, offset, p));
    if ((m = /^\/playlists\/(\d+)$/.exec(p))) {
      const pl = playlists.find((x) => String(x.id) === m[1]);
      return pl ? json(playlistJson(pl)) : json({}, 404);
    }
    if (p === '/tracks') return json(u.searchParams.get('ids').split(',').map(Number).map((id) => byId.get(id)).filter(Boolean));
    if ((m = /^\/tracks\/(\d+)\/related$/.exec(p))) return json(page((related[m[1]] ?? []).map((id) => byId.get(id)), limit, offset, p));
    if ((m = /^\/tracks\/(\d+)$/.exec(p))) return byId.has(Number(m[1])) ? json(byId.get(Number(m[1]))) : json({}, 404);
    if ((m = /^\/media\/soundcloud:tracks:(\d+)\/x\/stream\/(\w+)$/.exec(p))) {
      if (u.searchParams.get('track_authorization') !== 'auth-' + m[1]) return json({}, 403);
      if (m[2] === 'missing') return json({}, 404); // так SoundCloud иногда отвечает на один из форматов
      return json({ url: m[2] === 'hls' ? `https://cf-hls-media.sndcdn.com/${m[1]}/playlist.m3u8` : `https://cf-media.sndcdn.com/${m[1]}.128.mp3?Policy=x` });
    }
    return json({}, 404);
  }
  return { fetch, log, rotateClientId: (id) => { validId = id; } };
}
