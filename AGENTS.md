# Poliframe Fine Art development

- Preserve the upstream AGPL license and author attribution. Never publish changes to the upstream maintainer's repository or auto-update from upstream releases.
- Fine Art is the default single-image workflow. Legacy grid code remains available in source for reference and regression testing.
- Keep source photos out of commits. User photographs, their metadata, previews and exports are private test artifacts unless the user explicitly asks to publish them.
- Use src/shared/fine-art.ts for schema, validation, crop and millimetre layout. UI, CLI and native worker must share it.
- Never add a renderer-only filter that changes final image pixels. Preview and final output must call the same native Fine Art renderer.
- Keep interactive and reference sampling explicit in the UI and manifest. Interactive caches retain unbounded float32 source samples; reference previews and exports freshly verify/decode the original and bypass preview caches. Preserve final-PPI caption shaping, physical layout and fixed material seed across modes.
- Cache entries are immutable and content keyed; release their leases only after native reads end. After worker termination, call owner cleanup with the captured thread ID before removing job scratch files. Never use preview caches as project originals.
- Applying gear presets copies only selected resolved strings into project metadata. Lens maximum aperture is not exposure aperture; preset format descriptions must not trigger image crops. Keep private library notes out of artwork exports.
- All photographic ICC conversion is explicit Little CMS. Never silently assume an untagged profile, call Sharp.withMetadata() on photograph pixels, or pass managed pixels through implicit Sharp ICC conversion.
- Preserve floating linear working values outside [0,1] until destination encoding. Alpha and resampling belong in linear light. Keep photographic and simulated-material pixels separate by purpose.
- A new color, resampling, font or material behavior changes the rendering contract: add a targeted numerical or fixture test and bump the relevant version in the provenance record.
- Retain physical dimensions and a deterministic seed. Do not use Math.random(), current time, system fonts or remote assets in deterministic rendering.
- Keep the Noto CJK font as the lossless Brotli asset in vendor/fonts, with its OFL and original SHA-256. Run pnpm prepare:fonts to restore the ignored OTF offline; standard build/test commands do this automatically. Never substitute another font or download it during preparation.
- Reject unknown document/project versions and unsafe source references. Keep original-file overwrite protection in GUI and CLI.
- Run pnpm typecheck, pnpm test and pnpm build:app before a release. Validate a real export separately from the UI crop reference. Report platform and memory/performance limits honestly.
- Use pnpm 10.29.2 and the frozen lockfile. Keep architecture modules small; prefer upstream library functions over parallel implementations.
