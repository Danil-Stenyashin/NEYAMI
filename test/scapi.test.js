import test from 'node:test';
import assert from 'node:assert/strict';
import { createScApi, normalizeTrack, pickTranscoding, profileSlug, scUrl } from '../src/scapi.js';
import { remuxFragmented, parsePlaylist } from '../src/mp4.js';
import { fakeSoundCloud, scTrack, CLIENT_ID } from './fake-soundcloud.js';

// --- маленький fMP4 вручную: init + два сегмента по 3 сэмпла ---
const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
};
const u32 = (...v) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeUInt32BE(x, i * 4)); return b; };
function fmp4() {
  const mdhd = box('mdhd', u32(0, 0, 0, 44100, 0), Buffer.alloc(4));
  const stsd = box('stsd', u32(0, 1), box('mp4a', Buffer.alloc(28)));
  const init = Buffer.concat([box('ftyp', Buffer.from('iso6'), u32(0)), box('moov',
    box('trak', box('mdia', mdhd, box('minf', box('stbl', stsd)))),
    box('mvex', box('trex', u32(0, 1, 1, 1024, 0, 0))))]);
  const segment = (fill) => {
    const sizes = [3, 5, 4];
    const trun = (offset) => box('trun', u32(0x000201, sizes.length, offset), u32(...sizes));
    const traf = (offset) => box('traf', box('tfhd', u32(0x020000, 1)), trun(offset));
    const moofSize = box('moof', box('mfhd', u32(0, 1)), traf(0)).length;
    const moof = box('moof', box('mfhd', u32(0, 1)), traf(moofSize + 8));
    return Buffer.concat([moof, box('mdat', Buffer.alloc(12, fill))]);
  };
  return { init, segments: [segment(0xaa), segment(0xbb)] };
}
const findBox = (buf, type) => {
  const i = buf.indexOf(Buffer.from(type, 'latin1'));
  return i < 4 ? null : { start: i - 4, size: buf.readUInt32BE(i - 4), body: i + 4 };
};

test('fMP4 из HLS склеивается в обычный M4A с таблицей сэмплов', () => {
  const { init, segments } = fmp4();
  const out = remuxFragmented(init, segments);
  assert.equal(out.toString('latin1', 4, 8), 'ftyp');
  const stsz = findBox(out, 'stsz');
  assert.equal(out.readUInt32BE(stsz.body + 8), 6, 'шесть сэмплов');
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((i) => out.readUInt32BE(stsz.body + 12 + i * 4)), [3, 5, 4, 3, 5, 4]);
  const mdhd = findBox(out, 'mdhd');
  assert.equal(out.readUInt32BE(mdhd.body + 12), 44100);
  assert.equal(out.readUInt32BE(mdhd.body + 16), 6 * 1024, 'длительность известна заранее');
  const stco = findBox(out, 'stco');
  const first = out.readUInt32BE(stco.body + 8);
  const second = out.readUInt32BE(stco.body + 12);
  assert.equal(out[first], 0xaa);
  assert.equal(out[second], 0xbb);
  assert.equal(second - first, 12);
  assert.throws(() => remuxFragmented(init, [Buffer.from('nope')]), /нет аудиоданных/);
});

test('часовой микс: сотни тысяч сэмплов не ломают склейку', () => {
  const { init } = fmp4();
  const n = 200_000;
  const table = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) table.writeUInt32BE(1, i * 4);
  const traf = (offset) => box('traf', box('tfhd', u32(0x020000, 1)), box('trun', u32(0x000201, n, offset), table));
  const moofSize = box('moof', box('mfhd', u32(0, 1)), traf(0)).length;
  const moof = box('moof', box('mfhd', u32(0, 1)), traf(moofSize + 8));
  const out = remuxFragmented(init, [Buffer.concat([moof, box('mdat', Buffer.alloc(n, 0xcc))])]);
  assert.equal(out.readUInt32BE(findBox(out, 'stsz').body + 8), n);
  assert.equal(out.at(-1), 0xcc);
});

test('плейлист HLS: init, относительные адреса, шифрование не поддерживается', () => {
  const pl = parsePlaylist('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6,\na.m4s\n#EXTINF:6,\nhttps://cdn.sndcdn.com/b.m4s\n', 'https://x.sndcdn.com/p/list.m3u8?sig=1');
  assert.equal(pl.init, 'https://x.sndcdn.com/p/init.mp4');
  assert.deepEqual(pl.segments, ['https://x.sndcdn.com/p/a.m4s', 'https://cdn.sndcdn.com/b.m4s']);
  assert.throws(() => parsePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\nx.ts', 'https://a/'), /зашифрована/);
});

test('ссылки и профили SoundCloud', () => {
  assert.equal(scUrl('https://m.soundcloud.com/artist/song?utm_source=x'), 'https://soundcloud.com/artist/song');
  assert.equal(scUrl('https://soundcloud.com/artist/sets/mix'), 'https://soundcloud.com/artist/sets/mix');
  assert.equal(scUrl('https://on.soundcloud.com/AbCd1'), 'https://on.soundcloud.com/AbCd1');
  for (const bad of ['https://soundcloud.com.evil/a', 'https://soundcloud.com/discover', 'ftp://soundcloud.com/a', 'https://x@soundcloud.com/a']) assert.equal(scUrl(bad), null, bad);
  assert.equal(profileSlug('https://soundcloud.com/Some-DJ/likes'), 'some-dj');
  assert.equal(profileSlug('some_dj'), 'some_dj');
  assert.throws(() => profileSlug('https://soundcloud.com/you/likes'), { status: 400 });
  assert.throws(() => profileSlug('https://example.com/a'), { status: 400 });
});

test('трек SoundCloud: теги из жанра и тегов, обложка, отрывки Go+', () => {
  const t = normalizeTrack(scTrack(5, { genre: 'Hip-hop & Rap', tags: '"deep house" chill 2024' }));
  assert.deepEqual(t.tags, ['hip-hop', 'rap', 'deep-house', 'chill']);
  assert.equal(t.artwork, 'https://i1.sndcdn.com/artworks-5-t300x300.jpg');
  assert.equal(t.duration, 180);
  assert.equal(t.preview, false);
  assert.equal(normalizeTrack(scTrack(6, { snipped: true })).preview, true);
  assert.deepEqual(normalizeTrack(scTrack(8, { genre: 'Drum & Bass', tags: 'lo-fi' })).tags, ['drum-and-bass', 'lofi']);
  assert.deepEqual(normalizeTrack(scTrack(9, { genre: 'R&B & Soul' })).tags, ['rnb', 'soul']);
  const label = normalizeTrack(scTrack(7, { protocol: 'cbc-encrypted-hls', mime: 'audio/mp4; codecs="mp4a.40.2"' }));
  assert.deepEqual([label.drm, label.preview], [true, false], 'только зашифрованный поток — не превью, а «только в SoundCloud»');
  assert.equal(normalizeTrack({ kind: 'playlist' }), null);
  const pick = pickTranscoding([
    { url: 'o', format: { protocol: 'hls', mime_type: 'audio/ogg; codecs="opus"' } },
    { url: 'a', format: { protocol: 'hls', mime_type: 'audio/mp4; codecs="mp4a.40.2"' } },
    { url: 'e', format: { protocol: 'ctr-encrypted-hls', mime_type: 'audio/mpeg' } },
  ]);
  assert.equal(pick.url, 'a', 'AAC раньше Opus, зашифрованные потоки пропускаются');
  // так сейчас выглядит большинство треков SoundCloud: два AAC и адаптивный плейлист
  const real = pickTranscoding([
    { url: 'abr', quality: 'sq', format: { protocol: 'hls', mime_type: 'audio/mpegurl' } },
    { url: 'lq', quality: 'lq', format: { protocol: 'hls', mime_type: 'audio/mp4; codecs="mp4a.40.2"' } },
    { url: 'sq', quality: 'sq', format: { protocol: 'hls', mime_type: 'audio/mp4; codecs="mp4a.40.2"' } },
  ]);
  assert.equal(real.url, 'sq', '«audio/mpegurl» — не MP3; из двух AAC берём качество выше');
});

test('client_id: берётся со страницы и обновляется сам, когда SoundCloud его меняет', async () => {
  const sc = fakeSoundCloud({ tracks: [scTrack(1, { title: 'Night Drive' }), scTrack(2, { title: 'Morning' })] });
  const api = createScApi({ fetch: sc.fetch });
  const found = await api.search('night');
  assert.equal(api.clientId, CLIENT_ID);
  assert.deepEqual(found.items.map((t) => t.title), ['Night Drive']);
  sc.rotateClientId('Z'.repeat(32));
  const again = await api.search('morning');
  assert.equal(again.items[0].sc_id, 2);
  assert.equal(api.clientId, 'Z'.repeat(32));
  await assert.rejects(api.search(''), { status: 400 });
});

test('звук: целый mp3 и HLS с AAC', async () => {
  const { init, segments } = fmp4();
  const sc = fakeSoundCloud({
    tracks: [scTrack(1), scTrack(2, { protocol: 'hls', mime: 'audio/mp4; codecs="mp4a.40.2"' })],
    hls: () => ({ init, segments }),
  });
  const api = createScApi({ fetch: sc.fetch, clientId: CLIENT_ID });
  const mp3 = await api.audio(1);
  assert.equal(mp3.mime, 'audio/mpeg');
  assert.equal(mp3.data.toString(), 'ID3fake-1');
  const aac = await api.audio(2);
  assert.equal(aac.mime, 'audio/mp4');
  assert.equal(aac.ext, 'm4a');
  assert.equal(aac.data.toString('latin1', 4, 8), 'ftyp');
  assert.ok(sc.log.some((u) => u.includes('track_authorization=auth-2')), 'авторизация трека передаётся');

  // лучший поток ответил 404 — берём следующий, адаптивный плейлист не трогаем
  const media = (kind, quality, mime) => ({ url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:3/x/stream/${kind}`,
    preset: kind, quality, snipped: false, format: { protocol: 'hls', mime_type: mime } });
  const flaky = scTrack(3);
  flaky.media.transcodings = [media('hls', 'lq', 'audio/mp4; codecs="mp4a.40.2"'), media('missing', 'sq', 'audio/mp4; codecs="mp4a.40.2"'),
    media('abr', 'sq', 'audio/mpegurl')];
  const sc2 = fakeSoundCloud({ tracks: [flaky], hls: () => ({ init, segments }) });
  const fallback = await createScApi({ fetch: sc2.fetch, clientId: CLIENT_ID }).audio(3);
  assert.equal(fallback.mime, 'audio/mp4');
  assert.ok(sc2.log.some((u) => u.includes('/stream/missing')));
  assert.ok(!sc2.log.some((u) => u.includes('/stream/abr')));
});
