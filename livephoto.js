// Builds an iOS Live Photo pair (cover JPEG + QuickTime MOV) in the browser.
// No re-encoding of the video: the original samples are kept, the moov box is
// rewritten to add (1) the content identifier and (2) a still-image-time track.
// Works with Blob/File in browsers and in Node 22 (for tests).

const te = new TextEncoder();

// ---------- byte helpers ----------
const u8 = n => Uint8Array.of(n & 255);
const u16 = n => Uint8Array.of((n >>> 8) & 255, n & 255);
const u24 = n => Uint8Array.of((n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const u32 = n => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0); return b; };
const i32 = n => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, n); return b; };
const str = s => te.encode(s);
const bytes = p => (typeof p === 'string' ? str(p) : p);

function concat(parts) {
  const list = parts.flat(Infinity).map(bytes);
  let len = 0; for (const p of list) len += p.length;
  const out = new Uint8Array(len); let o = 0;
  for (const p of list) { out.set(p, o); o += p.length; }
  return out;
}
// type may be a 4-char string or 4 raw bytes
function box(type, ...parts) {
  const body = concat(parts);
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  out.set(bytes(type), 4); out.set(body, 8);
  return out;
}
const fullbox = (type, version, flags, ...parts) => box(type, u8(version), u24(flags), ...parts);

// ---------- parsing ----------
function readHeader(dv, pos, limit) {
  let size = dv.getUint32(pos);
  const type = String.fromCharCode(dv.getUint8(pos + 4), dv.getUint8(pos + 5), dv.getUint8(pos + 6), dv.getUint8(pos + 7));
  let hdr = 8, zero = false;
  if (size === 1) { size = Number(dv.getBigUint64(pos + 8)); hdr = 16; }
  else if (size === 0) { size = limit - pos; zero = true; }
  return { type, start: pos, size, hdr, zero };
}
function children(u, start, end) {
  const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
  const out = []; let p = start;
  while (p + 8 <= end) { const b = readHeader(dv, p, end); if (b.size < 8) break; out.push(b); p += b.size; }
  return out;
}
async function topLevel(blob) {
  const out = []; let pos = 0;
  while (pos + 8 <= blob.size) {
    const head = new Uint8Array(await blob.slice(pos, pos + 16).arrayBuffer());
    const dv = new DataView(head.buffer);
    const b = readHeader(dv, 0, blob.size - pos);
    b.start = pos; if (b.size < 8) throw new Error('Bad box at ' + pos);
    out.push(b); pos += b.size;
  }
  return out;
}

// ---------- MOV rewrite ----------
export async function buildLiveMov(blob, { uuid, coverSeconds = 0, date = new Date() }) {
  const tops = await topLevel(blob);
  const moovBox = tops.find(b => b.type === 'moov');
  if (!moovBox) throw new Error('No moov box: this does not look like an MP4/MOV video.');
  const moov = new Uint8Array(await blob.slice(moovBox.start, moovBox.start + moovBox.size).arrayBuffer());
  const dv = new DataView(moov.buffer);

  // Lay out the new file: ftyp(qt) + every other top box (except ftyp/moov) + metadata mdat + moov
  const ftyp = box('ftyp', 'qt  ', u32(0), 'qt  ');
  const parts = [ftyp]; const moves = []; let cur = ftyp.length;
  for (const b of tops) {
    if (b.type === 'ftyp' || b.type === 'moov') continue;
    let header;
    if (b.hdr === 16) { header = new Uint8Array(16); const h = new DataView(header.buffer); h.setUint32(0, 1); header.set(str(b.type), 4); h.setBigUint64(8, BigInt(b.size)); }
    else { header = concat([u32(b.size), b.type]); }
    parts.push(header, blob.slice(b.start + b.hdr, b.start + b.size));
    moves.push({ start: b.start, end: b.start + b.size, delta: cur - b.start });
    cur += b.size;
  }
  const shift = o => { const m = moves.find(m => o >= m.start && o < m.end); return m ? o + m.delta : o; };

  // Walk moov: patch chunk offsets in place, collect info
  let movieTimescale = 600, movieDuration = 0, nextTrackOff = -1, maxTrackId = 0, videoTrackId = 0, curTrack = 0;
  const kids = children(moov, 8, moov.length);
  const walk = (start, end) => {
    for (const b of children(moov, start, end)) {
      const body = b.start + b.hdr;
      if (['trak', 'mdia', 'minf', 'stbl'].includes(b.type)) walk(body, b.start + b.size);
      else if (b.type === 'tkhd') {
        const v = moov[body];
        curTrack = dv.getUint32(body + (v === 1 ? 20 : 12));
        maxTrackId = Math.max(maxTrackId, curTrack);
      } else if (b.type === 'hdlr') {
        const sub = String.fromCharCode(...moov.subarray(body + 8, body + 12));
        if (sub === 'vide' && !videoTrackId) videoTrackId = curTrack;
      } else if (b.type === 'stco') {
        const n = dv.getUint32(body + 4);
        for (let i = 0; i < n; i++) { const p = body + 8 + 4 * i; const nv = shift(dv.getUint32(p)); if (nv > 0xffffffff) throw new Error('Video too large'); dv.setUint32(p, nv); }
      } else if (b.type === 'co64') {
        const n = dv.getUint32(body + 4);
        for (let i = 0; i < n; i++) { const p = body + 8 + 8 * i; dv.setBigUint64(p, BigInt(shift(Number(dv.getBigUint64(p))))); }
      }
    }
  };
  for (const b of kids) {
    const body = b.start + b.hdr;
    if (b.type === 'mvhd') {
      const v = moov[body];
      movieTimescale = dv.getUint32(body + (v === 1 ? 20 : 12));
      movieDuration = v === 1 ? Number(dv.getBigUint64(body + 24)) : dv.getUint32(body + 16);
      nextTrackOff = body + (v === 1 ? 108 : 96);
    } else if (b.type === 'trak') walk(body, b.start + b.size);
  }
  const trackId = Math.max(maxTrackId + 1, nextTrackOff >= 0 ? dv.getUint32(nextTrackOff) : 0);
  if (nextTrackOff >= 0) dv.setUint32(nextTrackOff, trackId + 1);

  // Metadata sample: one still-image-time item (local key 1, int8 value -1)
  const sample = concat([u32(9), u32(1), u8(0)]);
  const metaMdat = box('mdat', sample);
  const sampleOffset = cur + 8;
  parts.push(metaMdat); cur += metaMdat.length;

  // still-image-time track
  const ts = 600, frame = 20; // media timescale 600, sample lasts 1/30 s (matches a known-good file)
  const coverMovie = Math.round(coverSeconds * movieTimescale);
  const frameMovie = Math.max(1, Math.round(frame / ts * movieTimescale));
  const elst = [];
  if (coverMovie > 0) elst.push([coverMovie, -1]);
  elst.push([frameMovie, 0]);
  const trackDur = elst.reduce((a, e) => a + e[0], 0);
  const matrix = [u32(0x10000), u32(0), u32(0), u32(0), u32(0x10000), u32(0), u32(0), u32(0), u32(0x40000000)];
  const keyId = u32(1);
  const trak = box('trak',
    fullbox('tkhd', 0, 0x03, u32(0), u32(0), u32(trackId), u32(0), u32(trackDur), u32(0), u32(0), u16(0), u16(0), u16(0), u16(0), matrix, u32(0), u32(0)),
    box('edts', fullbox('elst', 0, 0, u32(elst.length), elst.map(([d, t]) => [u32(d), i32(t), u16(1), u16(0)]))),
    box('mdia',
      fullbox('mdhd', 0, 0, u32(0), u32(0), u32(ts), u32(frame), u16(0x55c4), u16(0)),
      fullbox('hdlr', 0, 0, 'mhlr', 'meta', u32(0), u32(0), u32(0), u8(19), 'Core Media Metadata'),
      box('minf',
        fullbox('nmhd', 0, 0),
        box('dinf', fullbox('dref', 0, 0, u32(1), fullbox('alis', 0, 1))),
        box('stbl',
          fullbox('stsd', 0, 0, u32(1),
            box('mebx', new Uint8Array(6), u16(1),
              box('keys', box(keyId,
                box('keyd', 'mdta', 'com.apple.quicktime.still-image-time'),
                box('dtyp', u32(0), u32(65)))))),
          fullbox('stts', 0, 0, u32(1), u32(1), u32(frame)),
          fullbox('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1)),
          fullbox('stsz', 0, 0, u32(0), u32(1), u32(sample.length)),
          fullbox('stco', 0, 0, u32(1), u32(sampleOffset))))));

  // Movie-level metadata: replace any existing moov/meta with the content identifier
  const created = isoLocal(date);
  const meta = box('meta',
    fullbox('hdlr', 0, 0, u32(0), 'mdta', u32(0), u32(0), u32(0), u8(0)),
    fullbox('keys', 0, 0, u32(2), box('mdta', 'com.apple.quicktime.content.identifier'), box('mdta', 'com.apple.quicktime.creationdate')),
    box('ilst', box(u32(1), box('data', u32(1), u32(0), uuid)), box(u32(2), box('data', u32(1), u32(0), created))));

  const handlerOf = trak => { let h = ''; const w = (st, en) => { for (const b of children(moov, st, en)) { if (['mdia'].includes(b.type)) w(b.start + b.hdr, b.start + b.size); else if (b.type === 'hdlr' && !h) h = String.fromCharCode(...moov.subarray(b.start + b.hdr + 8, b.start + b.hdr + 12)); } }; w(trak.start + trak.hdr, trak.start + trak.size); return h; };
  const kept = kids.filter(b => b.type !== 'meta' && !(b.type === 'trak' && !['vide', 'soun'].includes(handlerOf(b)))).map(b => moov.subarray(b.start, b.start + b.size));
  const newMoov = box('moov', kept, trak, meta);
  parts.push(newMoov);
  return { blob: new Blob(parts, { type: 'video/quicktime' }), movieDuration: movieDuration / movieTimescale, trackId };
}

// ---------- dates ----------
const pad2 = n => String(n).padStart(2, '0');
const tz = d => { const m = -d.getTimezoneOffset(); return (m >= 0 ? '+' : '-') + pad2(Math.floor(Math.abs(m) / 60)) + pad2(Math.abs(m) % 60); };
// 2026-12-05T22:25:02-0600 (as iPhones write com.apple.quicktime.creationdate)
export const isoLocal = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${tz(d)}`;
const exifDate = d => `${d.getFullYear()}:${pad2(d.getMonth() + 1)}:${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
const exifTz = d => { const t = tz(d); return t.slice(0, 3) + ':' + t.slice(3); };

// ---------- TIFF IFD writer (big-endian). entries: [tag, type, count, valueBytes] ----------
function ifd(entries, at) {
  entries = [...entries].sort((a, b) => a[0] - b[0]);
  const head = 2 + entries.length * 12 + 4; let dataAt = at + head; const ents = [], data = [];
  for (const [tag, type, count, val] of entries) {
    let field;
    if (val.length <= 4) { field = new Uint8Array(4); field.set(val); }
    else { field = u32(dataAt); data.push(val); dataAt += val.length; if (val.length % 2) { data.push(u8(0)); dataAt++; } }
    ents.push(u16(tag), u16(type), u32(count), field);
  }
  return concat([u16(entries.length), ents, u32(0), data]);
}
const ascii0 = t => concat([t, u8(0)]);

// ---------- JPEG: add EXIF with dates and Apple MakerNote ContentIdentifier (tag 17) ----------
export function addAppleExif(jpeg, uuid, width = 0, height = 0, date = new Date()) {
  const id = ascii0(uuid);
  // MakerNote, 82 bytes like the known-good file: header + IFD (offsets relative to MakerNote start)
  const mnHead = concat(['Apple iOS', u8(0), u16(1), 'MM']);
  const mn = concat([mnHead, ifd([[0x0001, 9, 1, i32(14)], [0x0011, 2, id.length, id]], mnHead.length)]);
  const when = ascii0(exifDate(date)), off = ascii0(exifTz(date));
  // layout: header(8) | IFD0 | ExifIFD
  const ifd0Entries = e => [[0x010f, 2, 6, ascii0('Apple')], [0x0131, 2, 17, ascii0('Live Photo Maker')], [0x0132, 2, when.length, when], [0x8769, 4, 1, u32(e)]];
  const ifd0Len = ifd(ifd0Entries(0), 8).length;
  const exifAt = 8 + ifd0Len;
  const exif = ifd([
    [0x9000, 7, 4, str('0232')],
    [0x9003, 2, when.length, when], [0x9004, 2, when.length, when],
    [0x9010, 2, off.length, off], [0x9011, 2, off.length, off], [0x9012, 2, off.length, off],
    [0x927c, 7, mn.length, mn],
    [0xa001, 3, 1, u16(1)], [0xa002, 4, 1, u32(width)], [0xa003, 4, 1, u32(height)],
  ], exifAt);
  const tiff = concat(['MM', u16(42), u32(8), ifd(ifd0Entries(exifAt), 8), exif]);
  const app1Body = concat(['Exif', u8(0), u8(0), tiff]);
  const app1 = concat([u8(0xff), u8(0xe1), u16(app1Body.length + 2), app1Body]);
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('Not a JPEG');
  let ins = 2;
  if (jpeg[2] === 0xff && jpeg[3] === 0xe0) ins = 4 + ((jpeg[4] << 8) | jpeg[5]);
  return concat([jpeg.subarray(0, ins), app1, jpeg.subarray(ins)]);
}

// ---------- swap a content identifier in place (same length), for lab tests ----------
const UUID_RE = /[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}/;
export function findId(u) { const t = new TextDecoder('latin1').decode(u); const m = t.match(UUID_RE); return m ? m[0] : null; }
export function swapId(u, oldId, newId) {
  const out = u.slice(), a = str(oldId), b = str(newId); let n = 0;
  outer: for (let i = 0; i <= out.length - a.length; i++) { for (let j = 0; j < a.length; j++) if (out[i + j] !== a[j]) continue outer; out.set(b, i); n++; }
  return { bytes: out, count: n };
}

// ---------- .pvt metadata + store-only zip ----------
export const pvtPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>PFVideoComplementMetadataVersionKey</key>
	<string>1</string>
</dict>
</plist>
`;

const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u) { let c = 0xffffffff; for (let i = 0; i < u.length; i++) c = crcTable[(c ^ u[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
const le16 = n => Uint8Array.of(n & 255, (n >>> 8) & 255);
const le32 = n => Uint8Array.of(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255);

// entries: [{name, data: Uint8Array}] ; names ending in '/' are folders
export function zipStore(entries) {
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const locals = [], centrals = []; let off = 0;
  for (const e of entries) {
    const name = str(e.name), data = e.data || new Uint8Array(0), crc = crc32(data), dir = e.name.endsWith('/');
    const local = concat([le32(0x04034b50), le16(10), le16(0x0800), le16(0), le16(time), le16(date), le32(crc), le32(data.length), le32(data.length), le16(name.length), le16(0), name]);
    centrals.push(concat([le32(0x02014b50), le16(0x031e), le16(10), le16(0x0800), le16(0), le16(time), le16(date), le32(crc), le32(data.length), le32(data.length), le16(name.length), le16(0), le16(0), le16(0), le16(0), le32(dir ? ((0o40755 << 16) | 0x10) >>> 0 : (0o100644 << 16) >>> 0), le32(off), name]));
    locals.push(local, data); off += local.length + data.length;
  }
  const cd = concat(centrals);
  const end = concat([le32(0x06054b50), le16(0), le16(0), le16(entries.length), le16(entries.length), le32(cd.length), le32(off), le16(0)]);
  return new Blob([...locals, cd, end], { type: 'application/zip' });
}

// ---------- Trim without re-encoding ----------
// Keeps only video and audio tracks. The cut starts at the last video keyframe at or
// before startSec (so the clip may begin slightly early) and ends at endSec.
// Returns { blob, start, duration } with start = actual start time in seconds.
export async function trimVideo(blob, startSec, endSec) {
  const tops = await topLevel(blob);
  const moovBox = tops.find(b => b.type === 'moov');
  if (!moovBox) throw new Error('No moov box: this does not look like an MP4/MOV video.');
  const moov = new Uint8Array(await blob.slice(moovBox.start, moovBox.start + moovBox.size).arrayBuffer());
  const dv = new DataView(moov.buffer);
  const kidsOf = b => children(moov, b.start + b.hdr, b.start + b.size);
  const find = (b, type) => kidsOf(b).find(k => k.type === type);
  const raw = b => moov.subarray(b.start, b.start + b.size);
  const body = b => b.start + b.hdr;

  const top = children(moov, 8, moov.length);
  const mvhd = top.find(b => b.type === 'mvhd');
  const mv = moov[body(mvhd)];
  const movieTs = dv.getUint32(body(mvhd) + (mv === 1 ? 20 : 12));

  const tracks = [];
  for (const trak of top.filter(b => b.type === 'trak')) {
    const mdia = find(trak, 'mdia'); if (!mdia) continue;
    const hdlr = find(mdia, 'hdlr');
    const handler = String.fromCharCode(...moov.subarray(body(hdlr) + 8, body(hdlr) + 12));
    if (handler !== 'vide' && handler !== 'soun') continue;
    const mdhd = find(mdia, 'mdhd');
    const ts = dv.getUint32(body(mdhd) + (moov[body(mdhd)] === 1 ? 20 : 12));
    const minf = find(mdia, 'minf'), stbl = find(minf, 'stbl');
    const t = { trak, mdia, mdhd, minf, stbl, handler, ts };
    const s = {}; for (const k of kidsOf(stbl)) s[k.type] = k;
    if (!s.stts || !s.stsz || !s.stsc || !(s.stco || s.co64)) throw new Error('Unsupported video layout');
    // sizes
    const zb = body(s.stsz), fixed = dv.getUint32(zb + 4), n = dv.getUint32(zb + 8);
    const size = new Array(n); for (let i = 0; i < n; i++) size[i] = fixed || dv.getUint32(zb + 12 + 4 * i);
    // decode times + durations
    const dts = new Array(n), dur = new Array(n); { const b = body(s.stts), e = dv.getUint32(b + 4); let i = 0, d = 0;
      for (let k = 0; k < e; k++) { const c = dv.getUint32(b + 8 + 8 * k), delta = dv.getUint32(b + 12 + 8 * k); for (let j = 0; j < c && i < n; j++, i++) { dts[i] = d; dur[i] = delta; d += delta; } } }
    // composition offsets
    const cto = new Array(n).fill(0); if (s.ctts) { const b = body(s.ctts), e = dv.getUint32(b + 4); let i = 0;
      for (let k = 0; k < e; k++) { const c = dv.getUint32(b + 8 + 8 * k), o = dv.getInt32(b + 12 + 8 * k); for (let j = 0; j < c && i < n; j++, i++) cto[i] = o; } }
    // sync samples
    let sync = null; if (s.stss) { const b = body(s.stss), e = dv.getUint32(b + 4); sync = new Set(); for (let k = 0; k < e; k++) sync.add(dv.getUint32(b + 8 + 4 * k) - 1); }
    // offsets via stsc + stco/co64
    const co = s.stco || s.co64, cb = body(co), nc = dv.getUint32(cb + 4);
    const chunkOff = k => s.stco ? dv.getUint32(cb + 8 + 4 * k) : Number(dv.getBigUint64(cb + 8 + 8 * k));
    const sb = body(s.stsc), ns = dv.getUint32(sb + 4); const runs = [];
    for (let k = 0; k < ns; k++) runs.push([dv.getUint32(sb + 8 + 12 * k) - 1, dv.getUint32(sb + 12 + 12 * k), dv.getUint32(sb + 16 + 12 * k)]);
    const off = new Array(n); let i = 0, sdi = runs[0][2];
    for (let c = 0; c < nc && i < n; c++) { let r = runs[0]; for (const x of runs) if (x[0] <= c) r = x; let o = chunkOff(c); for (let j = 0; j < r[1] && i < n; j++, i++) { off[i] = o; o += size[i]; } }
    // original edit list start (e.g. B-frame delay or AAC priming), so times match what players show
    let mt = 0; const ed = find(trak, 'edts'), el = ed && find(ed, 'elst');
    if (el) { const b = body(el), v = moov[b], e = dv.getUint32(b + 4); for (let k = 0; k < e; k++) {
      const m = v === 1 ? Number(dv.getBigInt64(b + 8 + 20 * k + 8)) : dv.getInt32(b + 8 + 12 * k + 4); if (m >= 0) { mt = m; break; } } }
    Object.assign(t, { s, n, size, dts, dur, cto, sync, off, sdi, mt });
    tracks.push(t);
  }
  const video = tracks.find(t => t.handler === 'vide');
  if (!video) throw new Error('No video track found');

  // keyframe at or before the requested start (by presentation time)
  const vpts = i => (video.dts[i] + video.cto[i] - video.mt) / video.ts;
  let ki = 0;
  for (let i = 0; i < video.n; i++) if ((!video.sync || video.sync.has(i)) && vpts(i) <= startSec + 1e-6) ki = i;
  const kStart = vpts(ki);
  const lastEnd = Math.max(...Array.from({ length: video.n }, (_, i) => vpts(i) + video.dur[i] / video.ts));
  const end = Math.min(endSec, lastEnd);
  const segDur = Math.max(1, Math.round((end - kStart) * movieTs));

  // pick samples per track
  for (const t of tracks) {
    let a, d0;
    if (t === video) { a = ki; }
    else { a = 0; for (let i = 0; i < t.n; i++) if (t.dts[i] - t.mt <= kStart * t.ts) a = i; }
    let b = a; while (b < t.n && t.dts[b] - t.mt < end * t.ts) b++;
    if (b <= a) b = Math.min(t.n, a + 1);
    d0 = t.dts[a];
    t.a = a; t.b = b; t.d0 = d0;
    if (t === video) { let m = Infinity; for (let i = a; i < b; i++) m = Math.min(m, t.dts[i] + t.cto[i] - d0); t.mediaStart = Math.max(0, m); }
    else t.mediaStart = Math.max(0, Math.round(kStart * t.ts) + t.mt - d0);
  }

  // new file: ftyp + mdat(all kept samples, one chunk per track) + moov
  const ftyp = box('ftyp', 'qt  ', u32(0), 'qt  ');
  const dataParts = []; let dataLen = 0;
  for (const t of tracks) {
    t.chunkRel = dataLen;
    let rs = t.off[t.a], re = rs;
    for (let i = t.a; i < t.b; i++) {
      if (t.off[i] !== re) { dataParts.push(blob.slice(rs, re)); dataLen += re - rs; rs = t.off[i]; re = rs; }
      re += t.size[i];
    }
    dataParts.push(blob.slice(rs, re)); dataLen += re - rs;
  }
  const big = dataLen + 16 > 0xffffffff;
  const mdatHead = big ? concat([u32(1), 'mdat', (() => { const x = new Uint8Array(8); new DataView(x.buffer).setBigUint64(0, BigInt(dataLen + 16)); return x; })()]) : concat([u32(dataLen + 8), 'mdat']);
  const dataStart = ftyp.length + mdatHead.length;

  const rle = arr => { const out = []; for (const v of arr) { const l = out[out.length - 1]; if (l && l[1] === v) l[0]++; else out.push([1, v]); } return out; };
  const patchDur = (b, offV0, offV1, value) => { const c = raw(b).slice(); const v = c[b.hdr]; const p = b.hdr + (v === 1 ? offV1 : offV0); const d = new DataView(c.buffer);
    if (v === 1) d.setBigUint64(p, BigInt(value)); else d.setUint32(p, value); return c; };

  const traks = tracks.map(t => {
    const idx = []; for (let i = t.a; i < t.b; i++) idx.push(i);
    const mediaDur = idx.reduce((x, i) => x + t.dur[i], 0);
    const s = t.s;
    const stbl = box('stbl',
      raw(s.stsd),
      fullbox('stts', 0, 0, (r => [u32(r.length), r.map(([c, v]) => [u32(c), u32(v)])])(rle(idx.map(i => t.dur[i])))),
      s.ctts ? fullbox('ctts', moov[body(s.ctts)], 0, (r => [u32(r.length), r.map(([c, v]) => [u32(c), i32(v)])])(rle(idx.map(i => t.cto[i])))) : [],
      t.sync ? (k => fullbox('stss', 0, 0, u32(k.length), k.map(u32)))(idx.map((i, j) => t.sync.has(i) ? j + 1 : 0).filter(Boolean)) : [],
      s.sdtp ? fullbox('sdtp', 0, 0, moov.subarray(body(s.sdtp) + 4 + t.a, body(s.sdtp) + 4 + t.b)) : [],
      fullbox('stsc', 0, 0, u32(1), u32(1), u32(idx.length), u32(t.sdi)),
      fullbox('stsz', 0, 0, u32(0), u32(idx.length), idx.map(i => u32(t.size[i]))),
      big ? fullbox('co64', 0, 0, u32(1), (() => { const x = new Uint8Array(8); new DataView(x.buffer).setBigUint64(0, BigInt(dataStart + t.chunkRel)); return x; })())
          : fullbox('stco', 0, 0, u32(1), u32(dataStart + t.chunkRel)));
    const minf = box('minf', kidsOf(t.minf).filter(k => k.type !== 'stbl').map(raw), stbl);
    const mdia = box('mdia', kidsOf(t.mdia).map(k => k.type === 'mdhd' ? patchDur(k, 16, 24, mediaDur) : k.type === 'minf' ? minf : raw(k)));
    const edts = box('edts', fullbox('elst', 0, 0, u32(1), u32(segDur), i32(t.mediaStart), u16(1), u16(0)));
    return box('trak', kidsOf(t.trak).filter(k => !['edts', 'tref', 'mdia'].includes(k.type)).map(k => k.type === 'tkhd' ? patchDur(k, 20, 28, segDur) : raw(k)), edts, mdia);
  });
  const newMoov = box('moov', patchDur(mvhd, 16, 24, segDur), top.filter(b => b.type === 'udta').map(raw), traks);
  return { blob: new Blob([ftyp, mdatHead, ...dataParts, newMoov], { type: 'video/quicktime' }), start: kStart, duration: segDur / movieTs };
}
