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
export async function buildLiveMov(blob, { uuid, coverSeconds = 0 }) {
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
        moov[body + 3] |= 0x0f; // enabled | in movie | in preview | in poster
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
  const sample = concat([u32(9), u32(1), u8(0xff)]);
  const metaMdat = box('mdat', sample);
  const sampleOffset = cur + 8;
  parts.push(metaMdat); cur += metaMdat.length;

  // still-image-time track
  const ts = 600, frame = 1; // media timescale 600, sample lasts one tick (as iPhones write it)
  const coverMovie = Math.round(coverSeconds * movieTimescale);
  const frameMovie = Math.max(1, Math.round(frame / ts * movieTimescale));
  const elst = [];
  if (coverMovie > 0) elst.push([coverMovie, -1]);
  elst.push([frameMovie, 0]);
  const trackDur = elst.reduce((a, e) => a + e[0], 0);
  const matrix = [u32(0x10000), u32(0), u32(0), u32(0), u32(0x10000), u32(0), u32(0), u32(0), u32(0x40000000)];
  const keyId = u32(1);
  const trak = box('trak',
    fullbox('tkhd', 0, 0x0f, u32(0), u32(0), u32(trackId), u32(0), u32(trackDur), u32(0), u32(0), u16(0), u16(0), u16(0), u16(0), matrix, u32(0), u32(0)),
    box('edts', fullbox('elst', 0, 0, u32(elst.length), elst.map(([d, t]) => [u32(d), i32(t), u16(1), u16(0)]))),
    videoTrackId ? box('tref', box('cdsc', u32(videoTrackId))) : [],
    box('mdia',
      fullbox('mdhd', 0, 0, u32(0), u32(0), u32(ts), u32(frame), u16(0x55c4), u16(0)),
      fullbox('hdlr', 0, 0, 'mhlr', 'meta', u32(0), u32(0), u32(0), u8(0)),
      box('minf',
        box('gmhd', fullbox('gmin', 0, 0, u16(0x40), u16(0x8000), u16(0x8000), u16(0x8000), u16(0), u16(0))),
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
  const created = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const meta = box('meta',
    fullbox('hdlr', 0, 0, u32(0), 'mdta', u32(0), u32(0), u32(0), u8(0)),
    fullbox('keys', 0, 0, u32(2), box('mdta', 'com.apple.quicktime.content.identifier'), box('mdta', 'com.apple.quicktime.creationdate')),
    box('ilst', box(u32(1), box('data', u32(1), u32(0), uuid)), box(u32(2), box('data', u32(1), u32(0), created))));

  const kept = kids.filter(b => b.type !== 'meta').map(b => moov.subarray(b.start, b.start + b.size));
  const newMoov = box('moov', kept, trak, meta);
  parts.push(newMoov);
  return { blob: new Blob(parts, { type: 'video/quicktime' }), movieDuration: movieDuration / movieTimescale, trackId };
}

// ---------- JPEG: add EXIF with Apple MakerNote ContentIdentifier (tag 17) ----------
export function addAppleExif(jpeg, uuid, width = 0, height = 0) {
  const id = concat([uuid, u8(0)]);
  // MakerNote (offsets relative to its own start)
  const mnHead = concat(['Apple iOS', u8(0), u16(1), 'MM']); // 14 bytes
  const mnIfdLen = 2 + 2 * 12 + 4;
  const idOff = mnHead.length + mnIfdLen;
  const mn = concat([mnHead, u16(2),
    u16(0x0001), u16(9), u32(1), u32(11), // MakerNoteVersion (SLONG)
    u16(0x0011), u16(2), u32(id.length), u32(idOff), // ContentIdentifier (ASCII)
    u32(0), id]);
  // iPhones write a 1568-byte MakerNote; ImageIO is reported to ignore very small ones
  const mnFull = new Uint8Array(Math.max(1568, mn.length + (mn.length % 2))); mnFull.set(mn);
  const mnPad = mnFull;
  // TIFF
  const make = concat(['Apple', u8(0)]);
  const ifd0Off = 8, ifd0Len = 2 + 2 * 12 + 4;
  const makeOff = ifd0Off + ifd0Len;
  const exifOff = makeOff + make.length;
  const exifLen = 2 + 5 * 12 + 4;
  const mnOff = exifOff + exifLen;
  const tiff = concat(['MM', u16(42), u32(ifd0Off),
    u16(2), u16(0x010f), u16(2), u32(make.length), u32(makeOff),
    u16(0x8769), u16(4), u32(1), u32(exifOff), u32(0),
    make,
    u16(5),
    u16(0x9000), u16(7), u32(4), '0231', // ExifVersion
    u16(0x927c), u16(7), u32(mnFull.length), u32(mnOff), // MakerNote
    u16(0xa001), u16(3), u32(1), u16(1), u16(0), // ColorSpace sRGB
    u16(0xa002), u16(4), u32(1), u32(width), // PixelXDimension
    u16(0xa003), u16(4), u32(1), u32(height), // PixelYDimension
    u32(0),
    mnPad]);
  const app1Body = concat(['Exif', u8(0), u8(0), tiff]);
  const app1 = concat([u8(0xff), u8(0xe1), u16(app1Body.length + 2), app1Body]);
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('Not a JPEG');
  let ins = 2;
  if (jpeg[2] === 0xff && jpeg[3] === 0xe0) ins = 4 + ((jpeg[4] << 8) | jpeg[5]);
  return concat([jpeg.subarray(0, ins), app1, jpeg.subarray(ins)]);
}

// ---------- .pvt metadata + store-only zip ----------
export const pvtPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>PFVideoComplementMetadataVersionKey</key>
	<integer>1</integer>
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
    const local = concat([le32(0x04034b50), le16(20), le16(0x0800), le16(0), le16(time), le16(date), le32(crc), le32(data.length), le32(data.length), le16(name.length), le16(0), name]);
    centrals.push(concat([le32(0x02014b50), le16(20), le16(20), le16(0x0800), le16(0), le16(time), le16(date), le32(crc), le32(data.length), le32(data.length), le16(name.length), le16(0), le16(0), le16(0), le16(0), le32(dir ? 0x10 : 0), le32(off), name]));
    locals.push(local, data); off += local.length + data.length;
  }
  const cd = concat(centrals);
  const end = concat([le32(0x06054b50), le16(0), le16(0), le16(entries.length), le16(entries.length), le32(cd.length), le32(off), le16(0)]);
  return new Blob([...locals, cd, end], { type: 'application/zip' });
}
