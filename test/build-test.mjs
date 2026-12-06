import { buildLiveMov, addAppleExif, zipStore, pvtPlist } from '../livephoto.js';
import { readFileSync, writeFileSync } from 'node:fs';
const uuid = '5A8B1C2D-3E4F-4A5B-8C6D-7E8F9A0B1C2D';
for (const [inp, cover] of [['in_fast.mov', 0], ['in_end.mp4', 1.5]]) {
  const blob = new Blob([readFileSync('./test/fixtures/' + inp)]);
  const r = await buildLiveMov(blob, { uuid, coverSeconds: cover });
  writeFileSync('./test/fixtures/live_' + inp.replace(/\..*/, '') + '.mov', Buffer.from(await r.blob.arrayBuffer()));
  console.log(inp, r.movieDuration, r.trackId);
}
const jpg = addAppleExif(new Uint8Array(readFileSync('./test/fixtures/frame.jpg')), uuid, 720, 1280);
writeFileSync('./test/fixtures/live.jpg', jpg);
const mov = new Uint8Array(readFileSync('./test/fixtures/live_in_fast.mov'));
const z = zipStore([{ name: 'IMG_0001.pvt/' }, { name: 'IMG_0001.pvt/IMG_0001.JPG', data: jpg }, { name: 'IMG_0001.pvt/IMG_0001.MOV', data: mov }, { name: 'IMG_0001.pvt/metadata.plist', data: new TextEncoder().encode(pvtPlist) }]);
writeFileSync('./test/fixtures/IMG_0001.pvt.zip', Buffer.from(await z.arrayBuffer()));
