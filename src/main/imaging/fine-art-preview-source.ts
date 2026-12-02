import type { FineArtDocument } from '../../shared/fine-art'
import type { FineArtSourceInfo } from './fine-art-color'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { expandedImageSize } from '../../shared/fine-art'
import { acquireFineArtCache } from './fine-art-cache'
import {
  createFineArtColorSession,
  createFineArtWorkspace,
  encodeFineArtPixels,
  FINE_ART_COLOR_VERSION,
  fineArtNative,
  fineArtProfiles,
  inspectFineArtPreviewSource,
  prepareFineArtSource,
  sha256,
  stableFineArtJson,
} from './fine-art-color'
import { openFineArtTiff } from './fine-art-tiff'

/** Sampling changes are explicit and separate from the unchanged export CMM. */
export const FINE_ART_PREVIEW_VERSION = 'linear-pyramid-v1'
export const FINE_ART_PREVIEW_LEVELS = [1024, 2048, 4096] as const

interface SourceLevel {
  file: string
  width: number
  height: number
}

interface CachedSource {
  source: FineArtSourceInfo
  levels: SourceLevel[]
}

/**
 * Immutable, content-addressed float32 source pyramid. Only interactive work
 * uses it. Full-quality previews and exports inspect and decode the original.
 * RGB16 is converted before any reduction; the proxies never pass through RGB8.
 */
export async function prepareFineArtPreviewSource(
  path: string,
  settings: FineArtDocument['color'],
  output: FineArtDocument['output']['profile'],
  workspace: string,
  cacheRoot?: string,
) {
  const inspected = await inspectFineArtPreviewSource(path)
  const { icc, ...source } = inspected
  const session = await createFineArtColorSession(icc, settings, output)
  try {
    const key = sha256(stableFineArtJson({
      schema: FINE_ART_PREVIEW_VERSION,
      color: FINE_ART_COLOR_VERSION,
      source: source.sourceSha256,
      inputIcc: session.evidence.effectiveInputIccSha256,
      workingIcc: sha256((await fineArtProfiles()).srgb),
      settings,
      wasm: session.evidence.wasmSha256,
      native: sharp.versions,
    }))
    const entry = await acquireFineArtCache<CachedSource>(cacheRoot ?? join(workspace, 'preview-cache'), key, async (directory) => {
      const prepared = await prepareFineArtSource(path, settings, 'srgb', directory, inspected)
      try {
        const levels: SourceLevel[] = [{ file: 'source-linear32.tiff', width: source.width, height: source.height }]
        // Each level is sampled directly from the same full linear source;
        // repeated pyramid decimation must not accumulate color/phase error.
        for (const edge of FINE_ART_PREVIEW_LEVELS) {
          if (Math.max(source.width, source.height) <= edge)
            continue
          const file = `linear-${edge}.tiff`
          const info = await fineArtNative(prepared.linearPath)
            .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3', fastShrinkOnLoad: false })
            .tiff({ compression: 'none' })
            .toFile(join(directory, file))
          levels.push({ file, width: info.width, height: info.height })
        }
        if ((await inspectFineArtPreviewSource(path)).sourceSha256 !== source.sourceSha256)
          throw new Error('Source image changed while building its preview cache')
        levels.sort((a, b) => a.width * a.height - b.width * b.height)
        return { data: { source, levels }, files: levels.map(level => level.file) }
      }
      finally { prepared.session.close() }
    })
    try {
      const expectedNames = ['source-linear32.tiff', ...FINE_ART_PREVIEW_LEVELS.filter(edge => edge < Math.max(source.width, source.height)).map(edge => `linear-${edge}.tiff`)]
      if (entry.data.source.sourceSha256 !== source.sourceSha256
        || !Array.isArray(entry.data.levels) || !entry.data.levels.length
        || entry.data.levels.length !== expectedNames.length
        || new Set(entry.data.levels.map(level => level.file)).size !== expectedNames.length
        || expectedNames.some(name => !entry.data.levels.some(level => level.file === name))
        || entry.data.levels.some(level => !/^source-linear32\.tiff$|^linear-(?:1024|2048|4096)\.tiff$/.test(level.file)
          || !Number.isInteger(level.width) || !Number.isInteger(level.height)
          || level.width < 1 || level.height < 1 || level.width > source.width || level.height > source.height
          || (level.file === 'source-linear32.tiff' && (level.width !== source.width || level.height !== source.height))
          || (level.file !== 'source-linear32.tiff' && Math.max(level.width, level.height) !== Number(level.file.match(/\d+/)![0])))) {
        throw new Error('Invalid Fine Art source preview cache metadata')
      }
      // The manifest is editable local JSON. Check its dimensions against the
      // controlled raster header before using them for level selection.
      for (const level of entry.data.levels) {
        const reader = await openFineArtTiff(join(entry.directory, level.file), {
          width: level.width,
          height: level.height,
          channels: 4,
          depth: 'float',
        })
        await reader.close()
      }
      return {
        source,
        session,
        key,
        cacheHit: entry.hit,
        linearPath: join(entry.directory, 'source-linear32.tiff'),
        levels: entry.data.levels.map(level => ({ ...level, path: join(entry.directory, level.file) })).sort((a, b) => a.width * a.height - b.width * b.height),
        release: entry.release,
      }
    }
    catch (error) {
      await entry.release()
      throw error
    }
  }
  catch (error) {
    session.close()
    throw error
  }
}

/** Choose enough linear samples for the viewport, with a bounded rotate cost. */
export function chooseFineArtPreviewLevel(
  levels: Array<SourceLevel & { path: string }>,
  crop: FineArtDocument['crop'],
  width: number,
  height: number,
) {
  // Non-orthogonal rotation still needs its surrounding pixels. Bound the
  // interactive raster; the reference mode retains full-resolution sampling.
  const rotated = crop.rotation % 360 !== 0
  const candidates = rotated
    ? levels.filter(level => Math.max(level.width, level.height) <= 4096)
    : levels
  const available = candidates.length ? candidates : levels.slice(0, 1)
  const enough = (level: SourceLevel, oversampling: number) => {
    const expanded = expandedImageSize(level, crop.rotation)
    return expanded.width * crop.rect.width >= width * oversampling && expanded.height * crop.rect.height >= height * oversampling
  }
  const selected = available.find(level => enough(level, 1.5)) ?? available.at(-1)!
  return {
    ...selected,
    undersampled: !enough(selected, 1),
  }
}

/** Called on the image worker, so even the first LCMS conversion cannot block UI. */
export async function importFineArtPreview(
  path: string,
  policy: FineArtDocument['color']['untaggedPolicy'],
  cacheRoot: string,
  maxEdge = 1200,
  scratchRoot?: string,
) {
  if (!Number.isInteger(maxEdge) || maxEdge < 1 || maxEdge > 1600)
    throw new Error('Invalid source preview size')
  const directory = await createFineArtWorkspace(scratchRoot ?? cacheRoot)
  let prepared: Awaited<ReturnType<typeof prepareFineArtPreviewSource>> | undefined
  try {
    prepared = await prepareFineArtPreviewSource(path, {
      untaggedPolicy: policy,
      intent: 'relative-colorimetric',
      blackPointCompensation: true,
    }, 'srgb', directory, join(cacheRoot, 'sources'))
    const level = prepared.levels.find(item => Math.max(item.width, item.height) >= maxEdge) ?? prepared.levels.at(-1)!
    const reduced = join(directory, 'thumbnail-linear.tiff')
    const info = await fineArtNative(level.path)
      .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3', fastShrinkOnLoad: false })
      .tiff({ compression: 'none' })
      .toFile(reduced)
    const encoded = join(directory, 'thumbnail-encoded.tiff')
    await encodeFineArtPixels(reduced, encoded, info.width, info.height, 300, prepared.session, prepared.session.color('#ffffff'))
    const thumbnail = await sharp(encoded, { ignoreIcc: true }).keepIccProfile().pipelineColourspace('rgb16').toColourspace('srgb').png().toBuffer()
    if ((await inspectFineArtPreviewSource(path)).sourceSha256 !== prepared.source.sourceSha256)
      throw new Error('Source image changed during preview import')
    return { info: prepared.source, thumbnail: `data:image/png;base64,${thumbnail.toString('base64')}` }
  }
  finally {
    prepared?.session.close()
    await prepared?.release()
    await rm(directory, { recursive: true, force: true })
  }
}
