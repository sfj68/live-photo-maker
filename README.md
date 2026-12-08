# Live Photo Maker

Free, in-browser tool that turns a short video into an iOS Live Photo (which Messages can turn into an animated sticker) or a GIF. Everything runs on your device; nothing is uploaded.

**Live:** https://sfj68.github.io/live-photo-maker/

- Trim up to 10 s without re-encoding, pick a cover frame.
- Live Photo: saves as a `.pvt` zip. On iPhone: Files > Downloads > tap the zip > tap the `.pvt` > Share > Save to Photos. (Tested on iOS 18.7. The share sheet's "Save 2 Items" does not pair Live Photos, so the zip route is required.)
- GIF: 240 to 640 px, 10 to 20 fps, change-only frames to keep files small.
- `lab.html` is a diagnostics page that mixes a reference `.pvt` with our own files.

## How it works

A Live Photo is a JPEG and a QuickTime MOV that share a content identifier:

- `livephoto.js` rewrites the video's `moov` box without re-encoding: it sets the `qt` brand, adds `com.apple.quicktime.content.identifier`, and adds a timed metadata (`mebx`) track holding `com.apple.quicktime.still-image-time`.
- The cover frame is grabbed from a canvas as JPEG and gets an EXIF block with Apple MakerNote tag 17 (ContentIdentifier) set to the same UUID.
- Saving: a `.pvt` package (photo, MOV, `metadata.plist`) zipped for the Files app.
- GIFs: frames grabbed from the trimmed range, encoded in a worker with [gifenc](https://github.com/mattdesl/gifenc) (MIT, vendored). Pixels that barely change are left transparent.

## Test locally

```sh
node test/build-test.mjs   # needs fixture videos in test/fixtures (see script)
exiftool -ee -ContentIdentifier -StillImageTime out.mov
```

## Credits

Atom layout cross-checked against [efella/LivePhoto](https://github.com/efella/LivePhoto) (MIT): 1568-byte MakerNote, `gmhd` media header, `tref/cdsc` link to the video track, one-tick still-image-time sample, track flags 0xF.
