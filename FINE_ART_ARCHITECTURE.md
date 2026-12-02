# Fine Art alpha architecture and rendering contract

This is an implemented first iteration, not a commitment to all future product scope. The GUI, CLI and regression suite consume the same versioned document and native renderer.

## Module boundaries

| Module | Responsibility |
| --- | --- |
| `src/shared/fine-art.ts` | Serializable document, strict validation, dimensions in mm, crop math, caption fields and layout |
| `src/shared/fine-art-api.ts` | Narrow renderer-to-main API; the renderer never supplies arbitrary export paths |
| `src/main/imaging/fine-art-color.ts` | Container/ICC checks, exact input policy, Little CMS sessions, linear float interchange, bounded strips and encoding |
| `src/main/imaging/fine-art-materials.ts` | Pure descriptions of paper, mat, bevel, frame, shadows and deterministic physical textures |
| `src/main/imaging/fine-art-renderer.ts` | Shared physical scene, full-resolution reference and viewport rendering, photograph transforms, material composition, fixed-font Pango shaping and provenance |
| `src/main/imaging/fine-art-tiff.ts` | Validated positional reads of controlled RGB16/float32 TIFF intermediates, with a 16 MiB request ceiling |
| `src/main/imaging/fine-art-preview-source.ts` | Content-keyed full linear source and 1024/2048/4096 pyramid, source identity checks and level selection |
| `src/main/imaging/fine-art-cache.ts` | Immutable disk artifacts, checksums, atomic publication, LRU, active leases and stopped-worker recovery |
| `src/shared/fine-art-gear.ts` / `src/main/services/fine-art-gear.ts` | Versioned camera/lens presets, validation, explicit application to project metadata and atomic local persistence |
| `src/main/imaging/fine-art-worker.ts` | Native render worker; validates original hash before/after output |
| `src/main/ipc/fine-art.ts` | Trusted desktop IPC, dialogs, authorized asset IDs, cancellation and output transaction |
| `src/main/services/fine-art-projects.ts` | Portable project, content-addressed original copy, safe references and tamper checks |
| `src/main/services/fine-art-export.ts` | Image/record publication with rollback and recoverable backup on failure |
| `src/renderer/composables/useFineArtEditor.ts` | Document history, dirty state, serialized preview requests and stale-result protection |
| `src/renderer/components/editor/FineArt*.vue` | Editing controls and native raster display; crop reference is explicitly labeled |
| `src/main/fine-art-cli.ts` | Headless init/inspect/render/plan using the same document and native core |

The upstream grid editor is retained as source in `LegacyEditor.vue`. Fine Art is the application entry. Its dedicated native path does not call the old fixed-P3 compositor. Existing APIs and upstream regression tests remain available. Automatic updates from the upstream repository have been disabled for the fork.

## Geometry

1. Decode the source's EXIF orientation.
2. Rotate into an expanded bounding rectangle, then apply horizontal/vertical flips.
3. Apply the document's normalized crop within that expanded rectangle.
4. Fit the cropped image inside the physical image slot, preserving aspect ratio.
5. Derive paper, mat opening, page, caption and frame in millimetres. Round shared rectangle endpoints to raster pixels once.

`page.widthMm / heightMm` describe the sheet/backing extent. Page margins, paper borders, mat overlap and frame width are separate values. Mat overlap insets the paper rectangle; it covers real image pixels only when overlap exceeds paper border. A warning makes that consequence explicit. The default crop is the entire source, including a real negative edge; nominal 8×10 cropping is an explicit choice.

Display adds a wall background, frame and surrounding padding. Print uses the nominal page size, a white substrate and the complete laid-out photographic image plus optional text. Plan retains full physical frame and opening geometry without display padding and is exported as JSON. Plan measurements are design dimensions, not a fabrication tolerance certificate.

## Explicit color pipeline

The pipeline retains source RGB8/RGB16 values before any photographic ICC transformation. It rejects unknown input policy, invalid ICC headers, unsupported channel/depth combinations and unsupported multi-page images.

1. Read the embedded RGB ICC. If missing, reject by default. Only an explicit per-document `assume-srgb` policy assigns the pinned sRGB profile.
2. Decode/orient through Sharp with `ignoreIcc: true`. Expand to RGB16 as needed without converting the photograph to P3 or sRGB.
3. Little CMS converts RGB16 to **XYZ D50 float32**, using the selected relative-colorimetric or perceptual intent, explicit black-point compensation and `NOOPTIMIZE`.
4. Convert XYZ through the fixed sRGB profile's D50-adapted primary matrix to **linear RGB float32**. These are unbounded working values: negative and greater-than-one samples are retained. This is not a conversion into a clipped, encoded sRGB image.
5. Crop, resize and rotate with native float operations. All working photo rasters carry explicit RGBA with Alpha=1 or the decoded transparency: Sharp 0.35.5 incorrectly adds Alpha=255 when rotating a three-channel scRGB float image. Compose layers using bounded-strip linear OVER arithmetic, preserving negative and over-one RGB; the pinned native composite was empirically found to clamp negative channels. Material colors are interpreted as sRGB and separately converted to the working space. Material textures have physical millimetre wavelengths and an explicit seed. They do not modify opaque photographic pixels.
6. Shape captions with bundled fonts and native Pango/HarfBuzz. Convert their color separately; glyph coverage becomes alpha in the linear compositor. Missing glyphs fail explicitly.
7. Convert the finished linear image through XYZ D50 and Little CMS into the selected output ICC and quantize at the output boundary. Encode JPEG8 / PNG8 or16 / TIFF16 and attach the exact profile bytes.
8. Inspect actual output dimensions, precision, density and ICC, then record original, settings, profile, fonts, WASM, pixel and file hashes.

`lcms-wasm` is pinned at 1.0.5. Its JavaScript binding declares LCMS 2.16; the binding does not expose a runtime CMM version query. Provenance therefore records that declared version together with the exact WASM SHA-256. `sharp.versions.lcms` describes libvips' separately bundled LCMS, not the explicit photographic transform engine.

The sRGB/P3 output profiles come from the pinned libvips bundle and are hashed as exact bytes. No exported profile is created with a current-time header. Color intent and black-point compensation are active transform settings, not decorative metadata fields.

## Preview consistency and sampling

Renderer 1.1.0 provides two explicit sampling modes through the same native renderer:

- `full-master-reference`: exports and reference previews construct the complete linear master at the requested physical size/PPI. A reference preview then reduces that master with Lanczos3. Export always freshly verifies and decodes the original; interactive caches are not consulted.
- `linear-pyramid-v1`: the default desktop interactive mode calculates the same layout in millimetres, then rasterizes the scene at the bounded viewport size. The photo comes from a cached, unbounded float32 level selected from the full source and 1024/2048/4096 levels. Each level is reduced directly from the original linear source, after RGB16 ICC conversion, without an RGB8 intermediate. Deep unrotated crops can read a small rectangle of the full linear source directly. Reduced previews with rotation use at most the 4096 level and disclose insufficient samples. When the whole final raster fits the viewport, original-resolution source sampling is retained.

Both modes prepare the caption at final PPI, with identical font selection, glyph layout, fit decisions and line spacing. Interactive mode scales this existing mask instead of reshaping text at a smaller PPI. Material layers retain their physical coordinates, seed and color conversion. Completed interactive material TIFFs reuse the upstream `PreviewCache` LRU, capped at 96 MiB per worker; its key includes the rendering version, raster extent, every layer parameter and color evidence. Moving a crop does not require repainting identical paper and mat. Reference/export paths bypass this material cache.

Interactive sampling is an explicit approximation: proxy resampling, edge coverage, fine material texture and small caption rasterization can differ from a complete master reduced afterwards. The manifest records the sampling mode, full and viewport dimensions, and selected source-level dimensions. Physical layout, source identity, ICC evidence and font evidence are tested independently of pixel approximation. Full-size preview equality, cold/warm cache equality and original/reference/export precision remain separate regression checks. Numerical image comparisons are recorded in `FINE_ART_PERFORMANCE.md`.

The small crop reference remains an explicitly labeled interaction surface. Pointer moves are coalesced to animation frames; a gesture updates its rectangle locally and submits one native scene update after release. Preview jobs remain serialized, pending work is coalesced and stale revisions/quality modes cannot replace newer results. The displayed raster still depends on Chromium/OS monitor color handling and monitor calibration; this version does not perform printer soft proofing.

## Memory, disk and jobs

Fine Art caps input at 160 million pixels and 2 GiB, output at 100 million pixels, and raster sides at 65,535. Rotated intermediate bounds also have a budget. These limits are validated separately from the upstream 100 MP importer.

LCMS transforms use at most 65,536 pixels per call. Source working TIFFs are float RGBA (16 bytes/pixel); the opaque final master is float RGB. Disk-space preflight estimates the peak concurrent files with a safety margin. Linear and encoded intermediates use disk TIFFs rather than forcing a full raw buffer through Sharp. A small TIFF interchange writer writes standard tags and contiguous strips; it performs no color conversion. The companion reader uses positional I/O for just the requested strips or regions, preserving exact sample bytes. Repeated late-row extraction through fresh libvips decoders previously reread large prefixes; source conversion, composition, destination conversion and output verification now use bounded direct reads. This narrow reader rejects compressed, tiled, planar, associated-alpha and unsupported TIFFs; arbitrary user input containers still go through Sharp/libvips. Cropped working regions use the same reader, while whole-image resizes skip unnecessary full-raster copies.

Desktop preview and source thumbnails use a dedicated `FineArtCache` directory under application data, avoiding an unconditional system `/tmp` target that may be RAM-backed on Linux. `POLIFRAME_SCRATCH_DIR` can select a disk with sufficient space. CLI jobs and final export staging use the output filesystem. Import, source conversion, thumbnails and scene renders run on the native image worker; LCMS work cannot block the Electron main thread.

`FineArtCache/sources` holds published source entries under a 4 GiB LRU budget. Keys include original content hash, effective ICC, explicit input policy, intent/BPC, working ICC, color/preview contract, LCMS WASM and native-library versions. Crop, captions and matting style reuse this source conversion. A new process checks cache artifact SHA-256; repeated use checks their file identity/size/times and validates raster headers. Original identity for interactive work is reused only while device, inode, byte length and nanosecond mtime/ctime remain unchanged; exports hash afresh. Invalid artifacts rebuild rather than becoming authoritative originals.

Each cache entry is built privately, checked and atomically renamed. Leases protect active readers. The main process captures worker thread IDs and, after confirmed termination, removes that worker's incomplete work, leases (including interrupted lease writes) and abandoned lock while preserving completed entries and other readers. Dead-process builders are collected on cache initialization. Ordinary per-job directories are removed after completion/cancellation. Cache limits cover published artifacts, not the additional conversion/build work before publication; a new 100MP source still needs several GiB of free temporary space. OS kills can leave ordinary job directories, and an interactive cache-management UI remains deferred.

## Camera and lens library

The gear library has its own schema and revisioned JSON under `FineArtGear/gear-v1.json`. Built-in camera names supplied in the brief and clearly generic large-format/lens starting points do not imply ownership or invent hardware specifications. A user can create, duplicate, update and remove custom entries, with normalized name checks and a 200-entry limit. Atomic replacement and compare-and-swap revisions prevent silent stale edits within the application; corrupt/unknown-version files remain available for recovery. Shutdown waits for queued library writes.

Applying a preset copies resolved strings into `FineArtDocument.metadata` through an explicit field selection. Camera name and actual format are independent; a descriptive format never changes crop geometry. Optional focal length/maximum-aperture descriptions become part of the lens text, and maximum aperture never changes exposure aperture. Private preset notes are not included. Projects do not contain live preset IDs, so later library changes, deletion or moving a project to another machine cannot rewrite existing artwork metadata.

## Portability and output integrity

A project consists of a versioned `.pfart.json` plus a sibling `.assets` directory. The copied original is content addressed. JSON paths cannot escape the project parent through traversal or symlinks. Reopen verifies file length and SHA-256. Input and output must not resolve to the same original file.

The final image and `.render.json` are staged before publication. Rename failures restore prior files independently. If restoring a prior file also fails, the original backup remains beside the destination and the error names it. Two file renames cannot be an atomic filesystem transaction across a power loss; the manifest file hash detects a mismatched pair.

Determinism means identical output within a fixed rendering contract and versioned runtime. Cross-platform numerical identity is a separate acceptance target; all native library versions, runtime platform/architecture/Node/V8/Electron, and font hashes are retained for comparison. No current timestamp or random seed is introduced into rendered pixels or the deterministic manifest.

## Explicit next limits

Printer soft proof, arbitrary ICC assignment, exposure/curves/perspective, RAW/negative conversion, custom font import, multiple text blocks, a full template-manager UI, batch queue and MCP are deferred. The existing document, CLI and pure material description leave clear expansion points without claiming that those features already exist.
