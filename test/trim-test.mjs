import { trimVideo, buildLiveMov } from '../livephoto.js';
import { readFileSync, writeFileSync } from 'node:fs';
const dir = new URL('./fixtures/', import.meta.url).pathname;
for (const f of process.argv.slice(2)) {
  const src = new Blob([readFileSync(dir + f)]);
  const t = await trimVideo(src, 2.5, 5.5);
  const live = await buildLiveMov(t.blob, { uuid: '11111111-2222-3333-4444-555555555555', coverSeconds: 0 });
  writeFileSync(dir + 'live_trim_' + f, Buffer.from(await live.blob.arrayBuffer()));
  console.log(f, 'start', t.start.toFixed(3), 'dur', t.duration.toFixed(3));
}
