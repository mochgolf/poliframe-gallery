# Fine Art 1.1.0-alpha.1 validation

This is the historical alpha.1 baseline. Current alpha.2 camera/lens presets, preview/cache changes, 100MP measurements and regression results are recorded in [FINE_ART_PERFORMANCE.md](FINE_ART_PERFORMANCE.md).

Executed 2026-12-02 on Linux x64. Native engine: renderer 1.0.1, color strategy `lcms-xyz-float-v2`, Sharp 0.35.5 / libvips 8.18.7 / lcms-wasm 1.0.5. This describes observed results and their limits.

## Build and regression gates

- Frozen pnpm 10.29.2 dependency install: passed.
- Vue and main TypeScript checks: passed.
- Repository ESLint and authored-code whitespace checks: passed. Third-party license files retain their original bytes, including upstream line endings and whitespace.
- Production Vite and main build: passed.
- Full Vitest run: **24 files passed; 219 tests passed, 2 upstream host-fixture tests skipped; zero failed**, approximately 30 seconds in this environment.
- The native suite uses at most two simultaneous test files to avoid multiplying libvips threads and large allocations. An earlier run with unrestricted parallelism and concurrent manual rendering timed out an existing 15-second upstream transform test; with bounded concurrency its unchanged assertions passed in approximately 12 seconds. No assertion or timeout was weakened.

The two skips require macOS paths for an AdobeRGB1998 ICC profile and Arial.ttf, neither present on this Linux host. Fine Art fixed-font/CJK and sRGB/P3 tests ran and passed. The skipped cases remain visible in the test sources. CI is configured for Linux, Windows and macOS. Only this Linux run was observed; Windows/macOS are not certified by the workflow file alone.

### Source font packaging

The fixed Noto CJK font is stored as an 11,444,879-byte lossless Brotli asset. Standard build/test commands restore it offline using Node's built-in decompressor, verify its exact 16,437,364-byte length and SHA-256 `2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b`, then install it by atomic rename. A missing-font run of the standard test command restored the font and passed the existing CJK rendering case. A deliberately damaged generated font was restored by `build:main`; a subsequent preparation left an already valid font unchanged. Byte-for-byte comparison against the original font passed. OFL and source attribution are retained. This packaging change preserves the rendering font hash and adds no network request or dependency; it was verified with these targeted checks without repeating the full suite or rebuilding installers.

## Color and raster checks

The 25 dedicated color/renderer cases test more than file extension or declared precision:

- Explicit rejection of missing/invalid ICC; explicit assume-sRGB behavior.
- sRGB transfer function and half-white linear-light blending.
- Negative and above-one working values from saturated Display P3 inputs.
- 4096 distinct RGB16 levels preserved through CMS; actual output gradients retain high precision.
- JPEG8, PNG8, PNG16 and TIFF16 checked after encoding for dimensions, ICC bytes, actual sample depth and 300 PPI.
- Lossless output decoded pixel hashes equal encoding-stage RGB16 pixel hashes.
- Repeated export files and deterministic manifests are byte-identical within the pinned runtime. Two separate CLI processes also produced byte-identical actual-photo PNG16 outputs; records match after excluding the deliberately different output filename.
- Full preview matches export after display quantization; reduced preview agrees within one 8-bit code in the independent resize comparison.
- End-to-end saturated P3 green, including 7-degree rotation, differs by no more than three 16-bit codes at the tested interior pixel.
- Semitransparent P3 on white agrees within eight 16-bit codes with an independent linear P3 calculation.
- Print output excludes simulated paper color, material texture, frame and shadows.
- Fixed CJK fallback, missing-glyph rejection, disk/raster preflight, and preservation of original or existing output on failure.

Two native-library behaviors were found during these checks and handled explicitly: negative scRGB values were clipped by native composite, and an arbitrary rotation of a three-channel float image could introduce Alpha=255. The final path uses explicit float RGBA with Alpha in [0,1] and bounded linear OVER composition; native resize/rotation remain in use. These are covered by regression cases rather than hidden by clipping or tone changes.

## Geometry, project and controller checks

Pure millimetre geometry covers original/free/film presets, rotated bounds, crop drag/zoom, independent margins, paper/window overlap, caption reserve and material scale. The 617 crop preset is explicitly an approximate 3:1 rather than dividing the nominal centimetre numbers; actual scan bounds can always be retained with Original.

Project tests verify copying without modifying the original, reopening after rename/move, tamper detection even at unchanged file size, path and symlink containment, unknown versions and empty-source refusal. Transaction tests verify rollback at each rename stage and retention of recovery backups if rollback itself fails.

Desktop IPC tests verify cancelled dialogs and preflight, late render results after cancellation, changed originals, extension handling, the non-cancellable publication boundary and waiting for an active publication on shutdown. UI state cases cover seven workflows including undo/redo, stale preview rejection, asynchronous save/dirty state, cancel-before-replace, style reuse and explicit import profile policy.

## Actual photograph and Electron UI

A user-supplied 2048×1667 RGB8 WebP with embedded sRGB was used locally. It is **not committed to this repository**. The photograph's file hash remained unchanged. No creative exposure, curves or color adjustment was added.

The real production Electron application and native IPC were exercised for import, free rotation, 617 crop, full-film-edge reset, Chinese caption, display/print TIFF, project save, cancelling unsaved changes, reopening and replacing a photograph while retaining matting style. Only file picker paths were supplied by the test harness; image decoding, rendering, export and project operations were real.

The long UI chain preceded the final gamut fix. A final-core follow-up independently exercised reopen, style-preserving replacement, explicit missing-ICC policy, 0.5-degree rotation, full-edge reset and TIFF export. The final export was 2563×1972 RGB16 TIFF, 150 PPI, 480-byte ICC, with identical encoded/redecoded RGB16 hashes. A harness initially requested the wrong `.manifest.json` suffix after a successful export; the actual protocol is `.render.json`. The original harness log is retained, corrected, and followed by independent artifact/hash verification and a clean actual UI screenshot. Final verification reported PASS with no renderer errors.

The environment has no ordinary desktop display. A blank Electron window also crashes under headless Ozone unless offscreen mode is enabled. GUI tests therefore use the explicit `POLIFRAME_HEADLESS_TEST=1` switch. Normal application launches do not use this switch. This verifies application wiring and rendering here, not a normal Windows/macOS desktop session.

## Packaged Linux application

The final electron-builder Linux x64 package was launched from `dist/linux-unpacked/poliframe-fine-art`, without a repository argument and with a working directory outside the repository. The runtime reported `app.isPackaged=true`, application code under `resources/app.asar`, Electron 44.5.1 and the expected application version.

Opening the actual-photo archive project, rendering its mixed Chinese/Latin caption, and exporting PNG16 all passed through the native packaged IPC and worker path. The export was 1603×1225, 96 PPI, RGB16, 480-byte ICC and 6,076,617 bytes. Encoding/redecoded RGB16 pixel hashes matched; the original source hash was unchanged. Both Geist Mono and Noto CJK font hashes matched their files inside the packaged resources. The manifest recorded renderer 1.0.1 and `lcms-xyz-float-v2`. The harness returned PASS with no renderer errors.

The distributed AppImage was built from this package. This test exercised its unpacked application payload, not FUSE mounting or desktop integration on a separate Linux machine. It retained the same explicit headless/offscreen conditions described above. Windows and macOS installers have not been built or exercised in this environment.

## 101.76 megapixel capacity test

A single native invocation processed a generated **11648×8736 RGB16 TIFF** with embedded ICC. It crosses the old 100 MP admission limit and remains below the new 160 MP limit.

| Measurement | Observed value |
| --- | --- |
| Input size | 101,756,928 pixels; 610,543,600 bytes |
| Document/output | 400×300 mm sheet; 96 PPI display, 1640×1262 TIFF16 |
| Native wall time | 145.625 seconds |
| Kernel peak RSS | 840,964 KiB, approximately 821.25 MiB |
| Sampled temporary disk allocation | approximately 2.084 GiB, excluding fixed input and final output |
| Original hash | unchanged |
| Pre-resample encoded16 first row | bit-exact against generated source row |
| Pre-resample float RGBA first row | 11,648 distinct values per RGB channel, Alpha=1 |
| Lossless output pixel hash | equal before encoding and after decoding |

Sampling occurred every 250 ms, so a shorter disk peak may be missed. The test used a disk workspace rather than RAM-backed `/tmp`, and the runtime reported Sharp concurrency 1. It was one synthetic case, not a benchmark of actual GFX photographs, arbitrary 102 MP rotations or 102 MP final output. Frozen source/compiled fingerprints are retained with the private test evidence. A subsequent manifest-only addition records runtime platform/architecture/Node/V8/Electron; it does not change raster behavior.

## Performance boundary and next work

The full-resolution master makes consistency concrete but is slow. In the earlier UI observation with this small source, 300 PPI preview took approximately 17–18 seconds and 150 PPI approximately 5 seconds; those are not final-core or cross-hardware performance guarantees. Interactive crop references remain separate from the eventual native final preview. The 102 MP test must not be advertised as real-time.

A short I/O probe of the existing uncompressed stripped TIFF found that repeated late-strip extraction read large file prefixes even with `sequentialRead: false`. The flag had no reliable benefit, so it was not added. Controlled interchange strip access, source/material caching and tiled previews need targeted profiling and pixel-equivalence tests in the next iteration.

Printer soft proof, monitor calibration validation, custom ICC assignment, PDF/X, RAW/negative inversion and multi-platform visual acceptance are outside this alpha. The application records its choices and refuses unsupported cases rather than reporting these features as implemented.
