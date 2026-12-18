// Склейка HLS-сегментов fMP4 (init + moof/mdat) в обычный M4A с полной таблицей сэмплов.
// Браузер сразу знает длительность и перематывает без догрузки всего файла.
// Поддерживается одна аудиодорожка — именно так SoundCloud отдаёт AAC.

const u32 = (b, o) => b.readUInt32BE(o);

function* boxes(buf, start = 0, end = buf.length) {
  let o = start;
  while (o + 8 <= end) {
    let size = u32(buf, o);
    const type = buf.toString('latin1', o + 4, o + 8);
    let header = 8;
    if (size === 1) {
      if (o + 16 > end) return;
      size = Number(buf.readBigUInt64BE(o + 8));
      header = 16;
    } else if (size === 0) size = end - o;
    if (size < header || o + size > end) return;
    yield { type, start: o, body: o + header, end: o + size };
    o += size;
  }
}

function find(buf, path, start = 0, end = buf.length) {
  const [head, ...rest] = path;
  for (const box of boxes(buf, start, end)) {
    if (box.type !== head) continue;
    return rest.length ? find(buf, rest, box.body, box.end) : box;
  }
  return null;
}

function box(type, ...parts) {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}
function full(type, version, flags, ...parts) {
  const vf = Buffer.alloc(4);
  vf.writeUInt32BE(((version & 255) << 24) | (flags & 0xffffff), 0);
  return box(type, vf, ...parts);
}
/** 32-битные числа подряд. Массив, а не аргументы: в часовом миксе сотни тысяч сэмплов. */
function words(values) {
  const b = Buffer.alloc(values.length * 4);
  for (let i = 0; i < values.length; i++) b.writeUInt32BE(values[i] >>> 0, i * 4);
  return b;
}
const ints = (...values) => words(values);
const MATRIX = ints(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

function readInit(init) {
  const trak = find(init, ['moov', 'trak']);
  const mdhd = trak && find(init, ['mdia', 'mdhd'], trak.body, trak.end);
  const stsd = trak && find(init, ['mdia', 'minf', 'stbl', 'stsd'], trak.body, trak.end);
  if (!mdhd || !stsd) throw new Error('В HLS нет описания аудиодорожки');
  const version = init[mdhd.body];
  const timescale = u32(init, mdhd.body + (version === 1 ? 20 : 12));
  const defaults = { duration: 0, size: 0 };
  const trex = find(init, ['moov', 'mvex', 'trex']);
  if (trex) { defaults.duration = u32(init, trex.body + 12); defaults.size = u32(init, trex.body + 16); }
  return { timescale, stsd: init.subarray(stsd.start, stsd.end), defaults };
}

/** Сэмплы одного сегмента: [{offset, size, duration}] — смещения внутри буфера сегмента. */
function readSegment(seg, defaults) {
  const samples = [];
  for (const moof of boxes(seg)) {
    if (moof.type !== 'moof') continue;
    for (const traf of boxes(seg, moof.body, moof.end)) {
      if (traf.type !== 'traf') continue;
      const tfhd = find(seg, ['tfhd'], traf.body, traf.end);
      if (!tfhd) continue;
      const flags = u32(seg, tfhd.body) & 0xffffff;
      let p = tfhd.body + 8; // version/flags + track_ID
      let base = moof.start;
      if (flags & 0x1) { base = Number(seg.readBigUInt64BE(p)); p += 8; }
      if (flags & 0x2) p += 4;
      let defDuration = defaults.duration, defSize = defaults.size;
      if (flags & 0x8) { defDuration = u32(seg, p); p += 4; }
      if (flags & 0x10) { defSize = u32(seg, p); p += 4; }
      let cursor = null;
      for (const trun of boxes(seg, traf.body, traf.end)) {
        if (trun.type !== 'trun') continue;
        const tf = u32(seg, trun.body) & 0xffffff;
        const count = u32(seg, trun.body + 4);
        let q = trun.body + 8;
        let offset;
        if (tf & 0x1) { offset = base + seg.readInt32BE(q); q += 4; }
        else offset = cursor ?? (find(seg, ['mdat'], moof.end)?.body ?? moof.end + 8);
        if (tf & 0x4) q += 4;
        for (let i = 0; i < count; i++) {
          let duration = defDuration, size = defSize;
          if (tf & 0x100) { duration = u32(seg, q); q += 4; }
          if (tf & 0x200) { size = u32(seg, q); q += 4; }
          if (tf & 0x400) q += 4;
          if (tf & 0x800) q += 4;
          if (offset + size > seg.length) throw new Error('Сегмент HLS обрезан');
          samples.push({ offset, size, duration });
          offset += size;
        }
        cursor = offset;
      }
    }
  }
  return samples;
}

/**
 * @param {Buffer} init — сегмент инициализации (#EXT-X-MAP)
 * @param {Buffer[]} segments — медиасегменты по порядку
 * @returns {Buffer} обычный MP4 (ftyp + moov + mdat)
 */
export function remuxFragmented(init, segments) {
  const { timescale, stsd, defaults } = readInit(init);
  const chunks = []; // по одному чанку на сегмент
  const sizes = [];
  const durations = [];
  const payload = [];
  for (const seg of segments) {
    const samples = readSegment(seg, defaults);
    if (!samples.length) continue;
    chunks.push(samples.length);
    for (const s of samples) {
      sizes.push(s.size);
      durations.push(s.duration);
      payload.push(seg.subarray(s.offset, s.offset + s.size));
    }
  }
  if (!sizes.length) throw new Error('В HLS нет аудиоданных');
  const total = durations.reduce((a, b) => a + b, 0);

  const stts = [];
  for (const d of durations) {
    if (stts.length && stts.at(-1)[1] === d) stts.at(-1)[0]++;
    else stts.push([1, d]);
  }
  const stsc = [];
  chunks.forEach((n, i) => { if (!stsc.length || stsc.at(-1)[1] !== n) stsc.push([i + 1, n]); });

  const build = (offsets) => {
    const stbl = box('stbl', stsd,
      full('stts', 0, 0, ints(stts.length), words(stts.flat())),
      full('stsc', 0, 0, ints(stsc.length), words(stsc.flatMap(([first, n]) => [first, n, 1]))),
      full('stsz', 0, 0, ints(0, sizes.length), words(sizes)),
      full('stco', 0, 0, ints(offsets.length), words(offsets)));
    const minf = box('minf', full('smhd', 0, 0, Buffer.alloc(4)),
      box('dinf', full('dref', 0, 0, ints(1), full('url ', 0, 1))), stbl);
    const hdlr = full('hdlr', 0, 0, ints(0), Buffer.from('soun', 'latin1'), Buffer.alloc(12), Buffer.from('SoundHandler\0', 'latin1'));
    const lang = Buffer.alloc(4); lang.writeUInt16BE(0x55c4, 0); // und
    const mdhd = full('mdhd', 0, 0, ints(0, 0, timescale, total), lang);
    const tkhd = full('tkhd', 0, 7, ints(0, 0, 1, 0, total, 0, 0), Buffer.from([0, 0, 0, 0, 1, 0, 0, 0]), MATRIX, ints(0, 0));
    const mvhd = full('mvhd', 0, 0, ints(0, 0, timescale, total, 0x10000), Buffer.from([1, 0, 0, 0]), ints(0, 0), MATRIX, Buffer.alloc(24), ints(2));
    return box('moov', mvhd, box('trak', tkhd, box('mdia', mdhd, hdlr, minf)));
  };
  const ftyp = box('ftyp', Buffer.from('M4A ', 'latin1'), ints(0), Buffer.from('M4A mp42isom', 'latin1'));
  const moovSize = build(new Array(chunks.length).fill(0)).length;
  const offsets = [];
  let at = ftyp.length + moovSize + 8;
  let k = 0;
  for (const n of chunks) {
    offsets.push(at);
    for (let i = 0; i < n; i++) at += sizes[k++];
  }
  if (at > 0xffffffff) throw new Error('Слишком длинная запись');
  const mdat = Buffer.alloc(8);
  mdat.writeUInt32BE(at - ftyp.length - moovSize, 0);
  mdat.write('mdat', 4, 'latin1');
  // один буфер на весь файл: у двухчасового микса это около 100 МБ, лишняя копия ни к чему
  const head = Buffer.concat([ftyp, build(offsets), mdat]);
  const out = Buffer.allocUnsafe(at);
  head.copy(out, 0);
  let pos = head.length;
  for (const part of payload) pos += part.copy(out, pos);
  return out;
}

/** Разбор медиаплейлиста HLS: init (если есть) и сегменты с абсолютными адресами. */
export function parsePlaylist(text, base) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U') throw new Error('Неверный плейлист HLS');
  let init = null;
  const segments = [];
  for (const line of lines) {
    if (line.startsWith('#EXT-X-KEY') && !/METHOD=NONE/.test(line)) throw new Error('Запись зашифрована');
    if (line.startsWith('#EXT-X-MAP')) {
      const m = /URI="([^"]+)"/.exec(line);
      if (m) init = new URL(m[1], base).href;
    } else if (!line.startsWith('#')) segments.push(new URL(line, base).href);
  }
  if (!segments.length) throw new Error('Пустой плейлист HLS');
  return { init, segments };
}
