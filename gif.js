// GIF encoding on top of gifenc (MIT, vendored in ./vendor).
import { GIFEncoder, quantize, applyPalette } from './vendor/gifenc.esm.js';

// Encodes RGBA frames ({ data: Uint8ClampedArray, width, height }) into a looping GIF.
// Only pixels that visibly changed since the previous frame are stored; the rest are
// transparent so the earlier frame shows through. Each frame gets its own palette built
// from just its changed pixels, which keeps quality up and file size down.
// threshold: summed RGB difference (0 to 765) below which a pixel counts as unchanged.
export function encodeGif(frames, fps, onProgress = () => {}, { threshold = 36 } = {}) {
  const gif = GIFEncoder();
  const delay = Math.round(1000 / fps);
  const { width: w, height: h } = frames[0];
  const n = w * h;
  const shown = new Uint8ClampedArray(n * 4); // what a viewer currently sees
  const index = new Uint8Array(n);
  const changed = new Uint32Array(n);

  frames.forEach((f, fi) => {
    const px = f.data;
    let count = 0;
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      if (fi === 0 || Math.abs(px[o] - shown[o]) + Math.abs(px[o + 1] - shown[o + 1]) + Math.abs(px[o + 2] - shown[o + 2]) > threshold) changed[count++] = i;
    }
    if (count === 0) {
      // nothing moved: an all-transparent frame just holds the picture for one more tick
      index.fill(0);
      gif.writeFrame(index, w, h, { palette: [[0, 0, 0], [0, 0, 0]], delay, repeat: 0, transparent: true, transparentIndex: 0, dispose: 1 });
    } else {
      const sub = new Uint8ClampedArray(count * 4);
      for (let k = 0; k < count; k++) { const o = changed[k] * 4; sub[k * 4] = px[o]; sub[k * 4 + 1] = px[o + 1]; sub[k * 4 + 2] = px[o + 2]; sub[k * 4 + 3] = 255; }
      const first = fi === 0;
      const palette = quantize(sub, first ? 256 : 255, { format: 'rgb565' });
      const subIdx = applyPalette(sub, palette, 'rgb565');
      const t = palette.length; // transparent slot after the real colours
      if (!first) { palette.push([0, 0, 0]); index.fill(t); }
      for (let k = 0; k < count; k++) {
        const i = changed[k], c = palette[subIdx[k]], o = i * 4;
        index[i] = subIdx[k];
        shown[o] = c[0]; shown[o + 1] = c[1]; shown[o + 2] = c[2]; shown[o + 3] = 255;
      }
      gif.writeFrame(index, w, h, first
        ? { palette, delay, repeat: 0, dispose: 1 }
        : { palette, delay, repeat: 0, transparent: true, transparentIndex: t, dispose: 1 });
    }
    onProgress((fi + 1) / frames.length);
  });
  gif.finish();
  return gif.bytes();
}

// Size guess before encoding (bytes). Calibrated on phone video with the change-only
// encoder: up to about 0.35 bytes per pixel per frame on handheld video, plus a full first frame.
export const estimateGifBytes = (w, h, frames) => Math.round(w * h * (0.6 + 0.35 * Math.max(0, frames - 1)));
