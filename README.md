# Live Photo Maker

Free, in-browser tool that turns a short video into an iOS Live Photo (and, later, a GIF). Everything runs on your device; nothing is uploaded.

**Status: Phase 0 save-route test.** The page builds a Live Photo from your own video and lets you try three ways of saving it to Photos on iPhone, then checks whether Messages can make an animated sticker from it.

## How it works

A Live Photo is a JPEG and a QuickTime MOV that share a content identifier:

- `livephoto.js` rewrites the video's `moov` box without re-encoding: it sets the `qt` brand, adds `com.apple.quicktime.content.identifier`, and adds a timed metadata (`mebx`) track holding `com.apple.quicktime.still-image-time`.
- The cover frame is grabbed from a canvas as JPEG and gets an EXIF block with Apple MakerNote tag 17 (ContentIdentifier) set to the same UUID.
- Saving: the Web Share API with both files (Save 2 Items), or a `.pvt` zip for the Files app.

## Test locally

```sh
node test/build-test.mjs   # needs fixture videos in test/fixtures (see script)
exiftool -ee -ContentIdentifier -StillImageTime out.mov
```

## Credits

Atom layout cross-checked against [efella/LivePhoto](https://github.com/efella/LivePhoto) (MIT): 1568-byte MakerNote, `gmhd` media header, `tref/cdsc` link to the video track, one-tick still-image-time sample, track flags 0xF.
