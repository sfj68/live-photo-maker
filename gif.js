// GIF encoding on top of gifenc (MIT, vendored in ./vendor).
import { GIFEncoder, quantize, applyPalette } from './vendor/gifenc.esm.js';

// Encodes RGBA frames ({ data: Uint8ClampedArray, width, height }) into a looping GIF.
// Each frame gets its own 256-colour palette, which suits video better than one shared palette.
export function encodeGif(frames, fps, onProgress = () => {}) {
  const gif = GIFEncoder();
  const delay = Math.round(1000 / fps);
  frames.forEach((f, i) => {
    const palette = quantize(f.data, 256, { format: 'rgb565' });
    const index = applyPalette(f.data, palette, 'rgb565');
    gif.writeFrame(index, f.width, f.height, { palette, delay, repeat: 0 });
    onProgress((i + 1) / frames.length);
  });
  gif.finish();
  return gif.bytes();
}

// Rough size guess before encoding, from frame count and pixels (bytes).
export const estimateGifBytes = (w, h, frames) => Math.round(w * h * frames * 0.45);
