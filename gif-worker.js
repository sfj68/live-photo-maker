// Runs GIF encoding off the main thread so the page stays responsive.
import { encodeGif } from './gif.js?v=2';
self.onmessage = ({ data: { frames, fps } }) => {
  try {
    const bytes = encodeGif(frames.map(f => ({ ...f, data: new Uint8ClampedArray(f.data) })), fps, p => self.postMessage({ progress: p }));
    self.postMessage({ bytes }, [bytes.buffer]);
  } catch (e) { self.postMessage({ error: e.message }); }
};
