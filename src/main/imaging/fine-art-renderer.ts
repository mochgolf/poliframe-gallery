import type { Buffer } from 'node:buffer'
import type {
  FineArtDocument,
  FineArtLayout,
  FineArtRect,
} from '../../shared/fine-art'
import type {
  FineArtColorEvidence,
  FineArtColorSession,
  FineArtSourceInfo,
} from './fine-art-color'
import type { FineArtMaterialLayer } from './fine-art-materials'
import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import sharp from 'sharp'
import {
  calculateFineArtLayout,
  expandedImageSize,
  fineArtCaptionLines,
  validateFineArtDocument,
} from '../../shared/fine-art'
import { assertDistinctDestination } from '../services/fine-art-projects'
import {
  createFineArtTiffWriter,
  createFineArtWorkspace,
  encodeFineArtFile,
  encodeFineArtPixels,
  ensureFineArtDestination,
  ensureFineArtDiskSpace,
  FINE_ART_INPUT_PIXELS,
  FINE_ART_MAX_SIDE,
  FINE_ART_OUTPUT_PIXELS,
  FINE_ART_PREVIEW_EDGE,
  FINE_ART_STRIP_PIXELS,
  fineArtNative,
  hashFineArtDecodedPixels,
  hashFineArtFile,
  inspectFineArtPreviewSource,
  pixelBytes,
  prepareFineArtSource,
  sha256,
  stableFineArtJson,
  viewFloat,
} from './fine-art-color'
import {
  buildFineArtMaterialPlan,
  sampleFineArtTexture,
} from './fine-art-materials'
import { chooseFineArtPreviewLevel, FINE_ART_PREVIEW_VERSION, prepareFineArtPreviewSource } from './fine-art-preview-source'
import { openFineArtTiff } from './fine-art-tiff'
import { PreviewCache } from './preview-cache'
import './fonts'

export { inspectFineArtSource, renderSourcePreview } from './fine-art-color'

export const FINE_ART_RENDERER_VERSION = '1.1.0'
export const FINE_ART_FONTS: Readonly<Record<string, string>> = {
  'Geist Mono': 'GeistMono-Regular.ttf',
  'Inter': 'Inter-Regular.ttf',
  'Noto Sans CJK SC': 'NotoSansCJKsc-Regular.otf',
}

export interface FineArtRenderOptions {
  maxSize?: number
  resources?: string
  scratchDir?: string
  /** Reference keeps the full master path. Exports always use reference. */
  previewQuality?: 'interactive' | 'reference'
  previewCacheRoot?: string
}

export interface FineArtFontEvidence {
  family: string
  file: string
  sha256: string
}

interface FineArtTransformEvidence {
  orientation: 'exif-auto-orient-before-user-transform'
  rotation: 'none' | 'orthogonal-exact' | 'libvips-bilinear-linear-float32'
  expandedWidth: number
  expandedHeight: number
  cropPixels: { left: number, top: number, width: number, height: number }
  resizedWidth: number
  resizedHeight: number
}

export interface FineArtRenderManifest {
  schemaVersion: 1
  renderer: { name: 'poliframe-fine-art', version: string }
  source: FineArtSourceInfo
  settings: FineArtDocument
  settingsSha256: string
  color: FineArtColorEvidence
  transform: FineArtTransformEvidence
  raster: {
    role: 'preview' | 'export'
    fullWidth: number
    fullHeight: number
    width: number
    height: number
    format: 'png' | 'tiff' | 'jpeg'
    depth: 8 | 16
    dpi: number
    resampling: 'lanczos3-linear-float32'
    sampling: 'full-master-reference' | typeof FINE_ART_PREVIEW_VERSION
    sourceLevel: { width: number, height: number }
  }
  fonts: FineArtFontEvidence[]
  libraries: Record<string, string>
  runtime: { platform: string, architecture: string, node: string, v8: string, electron: string | null }
  hashes: {
    encodedRgb16PixelsSha256: string
    decodedOutputRgb16PixelsSha256: string
    outputFileSha256: string
  }
  warnings: string[]
}

export interface FineArtRenderResult {
  data: Buffer
  mimeType: 'image/png'
  width: number
  height: number
  layout: FineArtLayout
  warnings: string[]
  manifest: FineArtRenderManifest
  /** Kept outside the reproducibility manifest. */
  elapsedMs: number
  cacheHit?: boolean
}

export interface FineArtExportResult {
  width: number
  height: number
  layout: FineArtLayout
  warnings: string[]
  manifest: FineArtRenderManifest
  elapsedMs: number
}

const clamp01 = (value: number) => Math.max(0, Math.min(1, value))
// Reuse upstream's bounded worker-local LRU for completed material rasters.
// Panning a fixed crop does not require repainting identical paper and mat.
const materialPreviewCache = new PreviewCache(96 * 1024 ** 2)

async function cachedMaterialRaster(
  interactive: boolean,
  ...args: Parameters<typeof materialRaster>
) {
  if (!interactive)
    return materialRaster(...args)
  const [path, width, height, layout, layers, session, background] = args
  const key = sha256(stableFineArtJson({
    version: FINE_ART_RENDERER_VERSION,
    width,
    height,
    extent: { widthMm: layout.widthMm, heightMm: layout.heightMm },
    layers,
    color: session.evidence,
    background,
  }))
  let created = false
  const bytes = await materialPreviewCache.get(key, async () => {
    await materialRaster(...args)
    created = true
    return readFile(path)
  })
  if (!created)
    await writeFile(path, bytes, { flag: 'wx' })
}

/** Copy only the needed float pixels. No native decode of preceding rows. */
async function copyLinearRegion(input: string, output: string, rect: { left: number, top: number, width: number, height: number }) {
  const reader = await openFineArtTiff(input, { depth: 'float' })
  let writer: Awaited<ReturnType<typeof createFineArtTiffWriter>> | undefined
  try {
    writer = await createFineArtTiffWriter(output, { ...rect, channels: reader.channels, depth: 'float' })
    const rows = Math.max(1, Math.floor(FINE_ART_STRIP_PIXELS / rect.width))
    for (let y = 0; y < rect.height; y += rows) {
      await writer.write(await reader.readRegion({ ...rect, top: rect.top + y, height: Math.min(rows, rect.height - y) }))
    }
    await writer.close()
  }
  catch (error) {
    await writer?.close(false)
    throw error
  }
  finally { await reader.close() }
}

function pixelRect(rect: FineArtRect, scaleX: number, scaleY: number) {
  const left = Math.round(rect.x * scaleX)
  const top = Math.round(rect.y * scaleY)
  return {
    left,
    top,
    width: Math.max(1, Math.round((rect.x + rect.width) * scaleX) - left),
    height: Math.max(1, Math.round((rect.y + rect.height) * scaleY) - top),
  }
}

function rectangleCoverage(
  rect: FineArtRect,
  x: number,
  y: number,
  pixelWidth: number,
  pixelHeight: number,
) {
  const dx = Math.max(
    0,
    Math.min(x + pixelWidth / 2, rect.x + rect.width)
    - Math.max(x - pixelWidth / 2, rect.x),
  )
  const dy = Math.max(
    0,
    Math.min(y + pixelHeight / 2, rect.y + rect.height)
    - Math.max(y - pixelHeight / 2, rect.y),
  )
  return clamp01((dx * dy) / (pixelWidth * pixelHeight))
}

/** Numerical erf approximation; shadow = Gaussian convolution of a rectangle. */
function erf(value: number) {
  const sign = value < 0 ? -1 : 1
  const x = Math.abs(value)
  const t = 1 / (1 + 0.3275911 * x)
  const p
    = ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736)
      * t
      + 0.254829592)
    * t
  return sign * (1 - p * Math.exp(-x * x))
}

interface PreparedMaterial {
  layer: FineArtMaterialLayer
  color: [number, number, number]
  darkColor?: [number, number, number]
}

function sampleLayer(
  material: PreparedMaterial,
  x: number,
  y: number,
  pixelWidth: number,
  pixelHeight: number,
): [number, number, number, number] | null {
  const { layer, color } = material
  if (layer.kind === 'surface') {
    const alpha = clamp01(
      rectangleCoverage(layer.rect, x, y, pixelWidth, pixelHeight)
      - (layer.cutout
        ? rectangleCoverage(layer.cutout, x, y, pixelWidth, pixelHeight)
        : 0),
    )
    if (alpha <= 0)
      return null
    const variation = layer.texture
      ? sampleFineArtTexture(
          layer.texture,
          x - layer.rect.x,
          y - layer.rect.y,
          layer.rect,
        )
      : 0
    return [
      color[0] * (1 + variation),
      color[1] * (1 + variation),
      color[2] * (1 + variation),
      alpha,
    ]
  }
  if (layer.kind === 'shadow') {
    const sigma = Math.max(0.0001, layer.sigmaMm) * Math.SQRT2
    const left = layer.rect.x + layer.offsetXMm
    const top = layer.rect.y + layer.offsetYMm
    if (
      x < left - 4 * sigma
      || x > left + layer.rect.width + 4 * sigma
      || y < top - 4 * sigma
      || y > top + layer.rect.height + 4 * sigma
    ) {
      return null
    }
    const coverageX
      = (erf((x - left) / sigma) - erf((x - left - layer.rect.width) / sigma))
        / 2
    const coverageY
      = (erf((y - top) / sigma) - erf((y - top - layer.rect.height) / sigma)) / 2
    const alpha = clamp01(layer.opacity * coverageX * coverageY)
    return alpha > 0.000001 ? [color[0], color[1], color[2], alpha] : null
  }
  const { opening, widthMm } = layer
  const outer = {
    x: opening.x - widthMm,
    y: opening.y - widthMm,
    width: opening.width + 2 * widthMm,
    height: opening.height + 2 * widthMm,
  }
  const coverage = clamp01(
    rectangleCoverage(outer, x, y, pixelWidth, pixelHeight)
    - rectangleCoverage(opening, x, y, pixelWidth, pixelHeight),
  )
  if (coverage <= 0)
    return null
  const distances = [
    Math.abs(y - opening.y),
    Math.abs(x - opening.x),
    Math.abs(y - opening.y - opening.height),
    Math.abs(x - opening.x - opening.width),
  ]
  const nearest = distances.indexOf(Math.min(...distances))
  const face = nearest < 2 ? color : material.darkColor!
  return [face[0], face[1], face[2], coverage * layer.opacity]
}

/**
 * Paints only material reflectance/coverage; photographic samples never pass
 * through an SVG renderer, an 8-bit canvas, or a generated texture image.
 */
async function materialRaster(
  path: string,
  width: number,
  height: number,
  layout: FineArtLayout,
  layers: FineArtMaterialLayer[],
  session: FineArtColorSession,
  background?: string,
) {
  const channels = background ? 3 : 4
  const base = background ? session.color(background) : [0, 0, 0]
  const prepared = layers.map(layer => ({
    layer,
    color: session.color(
      layer.kind === 'bevel' ? layer.lightColor : layer.color,
    ),
    ...(layer.kind === 'bevel'
      ? { darkColor: session.color(layer.darkColor) }
      : {}),
  }))
  const writer = await createFineArtTiffWriter(path, {
    width,
    height,
    channels,
    depth: 'float',
  })
  const rows = Math.max(1, Math.floor(FINE_ART_STRIP_PIXELS / width))
  const pixelWidth = layout.widthMm / width
  const pixelHeight = layout.heightMm / height
  try {
    for (let top = 0; top < height; top += rows) {
      const rowCount = Math.min(rows, height - top)
      const pixels = new Float32Array(width * rowCount * channels)
      for (let row = 0; row < rowCount; row++) {
        const y = (top + row + 0.5) * pixelHeight
        for (let column = 0; column < width; column++) {
          const x = (column + 0.5) * pixelWidth
          let r = base[0]!
          let g = base[1]!
          let b = base[2]!
          let alpha = background ? 1 : 0
          for (const layer of prepared) {
            const sample = sampleLayer(layer, x, y, pixelWidth, pixelHeight)
            if (!sample)
              continue
            const coverage = sample[3]
            // Premultiplied accumulator; store unassociated pixels for libvips.
            r = sample[0] * coverage + r * (1 - coverage)
            g = sample[1] * coverage + g * (1 - coverage)
            b = sample[2] * coverage + b * (1 - coverage)
            alpha = coverage + alpha * (1 - coverage)
          }
          const offset = (row * width + column) * channels
          pixels[offset] = alpha > 0 ? r / alpha : 0
          pixels[offset + 1] = alpha > 0 ? g / alpha : 0
          pixels[offset + 2] = alpha > 0 ? b / alpha : 0
          if (channels === 4)
            pixels[offset + 3] = alpha
        }
      }
      await writer.write(pixelBytes(pixels))
    }
    await writer.close()
  }
  catch (error) {
    await writer.close(false)
    throw error
  }
}

async function photoRaster(
  document: FineArtDocument,
  sourcePath: string,
  workspace: string,
  width: number,
  height: number,
  sourceOwned = true,
) {
  let input = sourcePath
  let inputOwned = sourceOwned
  if (document.crop.rotation % 360) {
    const original = await sharp(sourcePath, { ignoreIcc: true }).metadata()
    const expanded = expandedImageSize(original, document.crop.rotation)
    if (
      Math.ceil(expanded.width) * Math.ceil(expanded.height)
      > FINE_ART_INPUT_PIXELS
      || expanded.width > FINE_ART_MAX_SIDE
      || expanded.height > FINE_ART_MAX_SIDE
    ) {
      throw new Error(
        'Rotated image bounds exceed the 160 megapixel / 65535 pixel intermediate budget',
      )
    }
    input = join(workspace, 'photo-rotated.tiff')
    await fineArtNative(sourcePath)
      .rotate(document.crop.rotation, {
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .tiff({ compression: 'none' })
      .toFile(input)
    if (inputOwned)
      await rm(sourcePath, { force: true })
    inputOwned = true
  }
  const flipRegion = document.crop.rotation % 360 === 0
  if (!flipRegion && (document.crop.flipX || document.crop.flipY)) {
    const flipped = join(workspace, 'photo-flipped.tiff')
    await fineArtNative(input)
      .flop(document.crop.flipX)
      .flip(document.crop.flipY)
      .tiff({ compression: 'none' })
      .toFile(flipped)
    if (inputOwned)
      await rm(input, { force: true })
    input = flipped
    inputOwned = true
  }
  const actual = await sharp(input, { ignoreIcc: true }).metadata()
  const crop = document.crop.rect
  const left = Math.max(
    0,
    Math.min(actual.width - 1, Math.round(crop.x * actual.width)),
  )
  const top = Math.max(
    0,
    Math.min(actual.height - 1, Math.round(crop.y * actual.height)),
  )
  const right = Math.min(
    actual.width,
    Math.max(left + 1, Math.round((crop.x + crop.width) * actual.width)),
  )
  const bottom = Math.min(
    actual.height,
    Math.max(top + 1, Math.round((crop.y + crop.height) * actual.height)),
  )
  const output = join(workspace, 'photo-sized.tiff')
  const rectangle = {
    left: flipRegion && document.crop.flipX ? actual.width - right : left,
    top: flipRegion && document.crop.flipY ? actual.height - bottom : top,
    width: right - left,
    height: bottom - top,
  }
  const wholeImage = rectangle.left === 0 && rectangle.top === 0 && rectangle.width === actual.width && rectangle.height === actual.height
  const region = wholeImage ? input : join(workspace, 'photo-region.tiff')
  if (!wholeImage) {
    await copyLinearRegion(input, region, rectangle)
    if (inputOwned)
      await rm(input, { force: true })
  }
  await fineArtNative(region)
    .flop(flipRegion && document.crop.flipX)
    .flip(flipRegion && document.crop.flipY)
    .resize(width, height, {
      fit: 'fill',
      kernel: 'lanczos3',
      fastShrinkOnLoad: false,
    })
    .tiff({ compression: 'none' })
    .toFile(output)
  if (!wholeImage || inputOwned)
    await rm(region, { force: true })
  const rotation: FineArtTransformEvidence['rotation']
    = document.crop.rotation % 360 === 0
      ? 'none'
      : document.crop.rotation % 90 === 0
        ? 'orthogonal-exact'
        : 'libvips-bilinear-linear-float32'
  return {
    path: output,
    transform: {
      orientation: 'exif-auto-orient-before-user-transform' as const,
      rotation,
      expandedWidth: actual.width,
      expandedHeight: actual.height,
      cropPixels: { left, top, width: right - left, height: bottom - top },
      resizedWidth: width,
      resizedHeight: height,
    },
  }
}

/**
 * A deliberately narrow OVER compositor. The pinned native composite path
 * clamps negative scRGB channels, which corrupts saturated P3 photographs.
 * Resize/rotation remain native; only this arithmetic is performed by strip.
 * Coverage is bounded to [0,1], but RGB is never clamped or gamma encoded.
 */
async function composeLinearScene(
  basePath: string,
  overlays: Array<{ input: string, left: number, top: number }>,
  outputPath: string,
  width: number,
  height: number,
) {
  const writer = await createFineArtTiffWriter(outputPath, {
    width,
    height,
    channels: 3,
    depth: 'float',
  })
  const rows = Math.max(1, Math.floor(FINE_ART_STRIP_PIXELS / width))
  const readers: Awaited<ReturnType<typeof openFineArtTiff>>[] = []
  try {
    const base = await openFineArtTiff(basePath, { width, height, channels: 3, depth: 'float' })
    readers.push(base)
    const layers = []
    for (const overlay of overlays) {
      const reader = await openFineArtTiff(overlay.input, { depth: 'float' })
      readers.push(reader)
      layers.push({ ...overlay, reader, metadata: reader })
    }
    for (let top = 0; top < height; top += rows) {
      const rowCount = Math.min(rows, height - top)
      const pixels = viewFloat(
        await base.readRegion({ left: 0, top, width, height: rowCount }),
      )
      for (const layer of layers) {
        const left = Math.max(0, layer.left)
        const right = Math.min(width, layer.left + layer.metadata.width)
        const firstRow = Math.max(top, layer.top)
        const lastRow = Math.min(
          top + rowCount,
          layer.top + layer.metadata.height,
        )
        if (left >= right || firstRow >= lastRow)
          continue
        const overlayWidth = right - left
        const channels = layer.metadata.channels
        const source = viewFloat(
          await layer.reader.readRegion({
            left: left - layer.left,
            top: firstRow - layer.top,
            width: overlayWidth,
            height: lastRow - firstRow,
          }),
        )
        for (let row = firstRow; row < lastRow; row++) {
          for (let x = left; x < right; x++) {
            const from
              = ((row - firstRow) * overlayWidth + x - left) * channels
            const to = ((row - top) * width + x) * 3
            const alpha = channels === 4 ? clamp01(source[from + 3]!) : 1
            if (!Number.isFinite(alpha))
              throw new Error('Non-finite layer coverage')
            if (!alpha)
              continue
            pixels[to] = source[from]! * alpha + pixels[to]! * (1 - alpha)
            pixels[to + 1]
              = source[from + 1]! * alpha + pixels[to + 1]! * (1 - alpha)
            pixels[to + 2]
              = source[from + 2]! * alpha + pixels[to + 2]! * (1 - alpha)
          }
        }
      }
      await writer.write(pixelBytes(pixels))
    }
    await writer.close()
  }
  catch (error) {
    await writer.close(false)
    throw error
  }
  finally {
    await Promise.all(readers.map(reader => reader.close()))
  }
}

interface RegisteredFont extends FineArtFontEvidence {
  path: string
  hasGlyph: (codepoint: number) => boolean
}
const fontCache = new Map<string, Promise<RegisteredFont>>()

/**
 * Small cmap reader for an explicit missing-glyph check; Pango/HarfBuzz still
 * perform all shaping. No system font is silently substituted.
 */
function fontHasGlyph(data: Buffer): (codepoint: number) => boolean {
  if (data.length < 12)
    throw new Error('Invalid bundled font')
  const tableCount = data.readUInt16BE(4)
  let cmap = -1
  for (let i = 0; i < tableCount; i++) {
    const offset = 12 + i * 16
    if (offset + 16 > data.length)
      throw new Error('Invalid font table directory')
    if (data.toString('ascii', offset, offset + 4) === 'cmap')
      cmap = data.readUInt32BE(offset + 8)
  }
  if (cmap < 0 || cmap + 4 > data.length)
    throw new Error('Bundled font has no cmap')
  const subtables: Array<(point: number) => boolean> = []
  const count = data.readUInt16BE(cmap + 2)
  for (let i = 0; i < count; i++) {
    const record = cmap + 4 + i * 8
    if (record + 8 > data.length)
      throw new Error('Invalid font cmap directory')
    const platform = data.readUInt16BE(record)
    const encoding = data.readUInt16BE(record + 2)
    if (platform !== 0 && !(platform === 3 && [1, 10].includes(encoding)))
      continue
    const offset = cmap + data.readUInt32BE(record + 4)
    if (offset + 2 > data.length)
      throw new Error('Invalid font cmap offset')
    const format = data.readUInt16BE(offset)
    if (format === 12) {
      if (offset + 16 > data.length)
        throw new Error('Invalid font cmap format 12')
      const groups = data.readUInt32BE(offset + 12)
      if (offset + 16 + groups * 12 > data.length)
        throw new Error('Invalid font cmap groups')
      subtables.push((point) => {
        let left = 0
        let right = groups - 1
        while (left <= right) {
          const mid = (left + right) >>> 1
          const entry = offset + 16 + mid * 12
          const start = data.readUInt32BE(entry)
          const end = data.readUInt32BE(entry + 4)
          if (point < start)
            right = mid - 1
          else if (point > end)
            left = mid + 1
          else return data.readUInt32BE(entry + 8) + point - start !== 0
        }
        return false
      })
    }
    else if (format === 4) {
      const length = data.readUInt16BE(offset + 2)
      const segments = data.readUInt16BE(offset + 6) / 2
      if (offset + length > data.length || segments < 1)
        throw new Error('Invalid font cmap format 4')
      const end = offset + 14
      const start = end + segments * 2 + 2
      const delta = start + segments * 2
      const range = delta + segments * 2
      subtables.push((point) => {
        if (point > 65535)
          return false
        for (let segment = 0; segment < segments; segment++) {
          if (point > data.readUInt16BE(end + segment * 2))
            continue
          if (point < data.readUInt16BE(start + segment * 2))
            return false
          const displacement = data.readUInt16BE(range + segment * 2)
          const adjustment = data.readInt16BE(delta + segment * 2)
          if (!displacement)
            return ((point + adjustment) & 65535) !== 0
          const glyph
            = range
              + segment * 2
              + displacement
              + 2 * (point - data.readUInt16BE(start + segment * 2))
          return (
            glyph + 2 <= offset + length
            && data.readUInt16BE(glyph) !== 0
            && ((data.readUInt16BE(glyph) + adjustment) & 65535) !== 0
          )
        }
        return false
      })
    }
  }
  if (!subtables.length)
    throw new Error('Bundled font has no supported Unicode cmap')
  return codepoint => subtables.some(table => table(codepoint))
}

async function registeredFont(
  resources: string,
  family: string,
): Promise<RegisteredFont> {
  const file = FINE_ART_FONTS[family]
  if (!file)
    throw new Error(`Unsupported Fine Art font family: ${family}`)
  const path = join(resources, 'fonts', file)
  const info = await stat(path).catch(() => {
    throw new Error(`Bundled font is missing: ${file}`)
  })
  const key = `${path}:${info.size}:${info.mtimeMs}`
  let pending = fontCache.get(key)
  if (!pending) {
    pending = (async () => {
      const bytes = await readFile(path)
      const hasGlyph = fontHasGlyph(bytes)
      await sharp({
        text: {
          text: 'A',
          font: `${family} 10`,
          fontfile: path,
          dpi: 72,
          rgba: true,
        },
      })
        .png()
        .toBuffer()
      return { family, file, sha256: sha256(bytes), path, hasGlyph }
    })()
    fontCache.set(key, pending)
  }
  return pending
}

function escapeMarkup(text: string) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

async function prepareCaption(
  document: FineArtDocument,
  layout: FineArtLayout,
  resources: string,
  scaleX: number,
  scaleY: number,
  warnings: string[],
) {
  const lines = fineArtCaptionLines(document)
  if (!document.caption.enabled || !layout.caption || !lines.length)
    return null
  const primary = await registeredFont(resources, document.caption.fontFamily)
  const text = lines.join('\n').replace(/\t/g, '    ')
  const codepoints = Array.from(text)
    .map(character => character.codePointAt(0)!)
    .filter(point => point !== 10 && point !== 13)
  const fonts = [primary]
  if (
    codepoints.some(point => !primary.hasGlyph(point))
    && primary.family !== 'Noto Sans CJK SC'
  ) {
    fonts.push(await registeredFont(resources, 'Noto Sans CJK SC'))
  }
  const missing = [
    ...new Set(
      codepoints.filter(point => !fonts.some(font => font.hasGlyph(point))),
    ),
  ]
  if (missing.length) {
    throw new Error(
      `Bundled fonts do not contain ${missing
        .slice(0, 8)
        .map(point => `U+${point.toString(16).toUpperCase()}`)
        .join(', ')}; choose different text or an available font`,
    )
  }
  const rect = pixelRect(layout.caption, scaleX, scaleY)
  // Bound the native text raster before asking Pango to allocate it. The
  // estimate is deliberately conservative and does not replace font shaping.
  const emPixels = (document.caption.fontSizePt * document.output.dpi) / 72
  const longest = Math.max(...lines.map(line => Array.from(line).length))
  if (
    longest * emPixels > FINE_ART_MAX_SIDE
    || longest * emPixels * emPixels * lines.length * document.caption.lineHeight
    > 16_000_000
  ) {
    throw new Error(
      'Caption is too long for a bounded native text raster; shorten it or reduce its size',
    )
  }
  const renderMask = (size: number) =>
    sharp({
      text: {
        text: `<span foreground="#ffffff">${escapeMarkup(text)}</span>`,
        font: `${fonts.map(font => font.family).join(',')} ${size}`,
        fontfile: primary.path,
        dpi: document.output.dpi,
        rgba: true,
        spacing: Math.max(
          0,
          Math.round(
            ((document.caption.lineHeight - 1) * size * document.output.dpi)
            / 72,
          ),
        ),
        align: document.caption.align,
      },
    })
      .raw()
      .toBuffer({ resolveWithObject: true })
  let mask = await renderMask(document.caption.fontSizePt)
  const fit = Math.min(
    1,
    rect.width / mask.info.width,
    rect.height / mask.info.height,
  )
  if (fit < 1) {
    const size = document.caption.fontSizePt * fit * 0.995
    if (size < 4) {
      throw new Error(
        'Caption cannot fit the reserved area at a readable size; shorten it or enlarge the area',
      )
    }
    mask = await renderMask(size)
    warnings.push(
      `Caption font was reduced from ${document.caption.fontSizePt.toFixed(2)} pt to ${size.toFixed(2)} pt to fit its reserved area`,
    )
  }
  if (
    mask.info.width > rect.width
    || mask.info.height > rect.height
    || mask.info.channels !== 4
  ) {
    throw new Error('Native caption exceeded its reserved area')
  }
  const offset
    = document.caption.align === 'right'
      ? rect.width - mask.info.width
      : document.caption.align === 'center'
        ? Math.floor((rect.width - mask.info.width) / 2)
        : 0
  return {
    mask,
    left: rect.left + offset,
    top: rect.top,
    fonts: fonts.map(
      ({ path: _path, hasGlyph: _hasGlyph, ...evidence }) => evidence,
    ),
  }
}

async function captionRaster(
  caption: NonNullable<Awaited<ReturnType<typeof prepareCaption>>>,
  workspace: string,
  session: FineArtColorSession,
  hexColor: string,
  scaleX = 1,
  scaleY = 1,
) {
  const { mask } = caption
  const color = session.color(hexColor)
  const pixels = new Float32Array(mask.info.width * mask.info.height * 4)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = color[0]
    pixels[i + 1] = color[1]
    pixels[i + 2] = color[2]
    pixels[i + 3] = mask.data[i + 3]! / 255
  }
  const path = join(workspace, 'caption-linear.tiff')
  const writer = await createFineArtTiffWriter(path, {
    width: mask.info.width,
    height: mask.info.height,
    channels: 4,
    depth: 'float',
  })
  try {
    await writer.write(pixelBytes(pixels))
    await writer.close()
  }
  catch (error) {
    await writer.close(false)
    throw error
  }
  let input = path
  const left = Math.round(caption.left * scaleX)
  const top = Math.round(caption.top * scaleY)
  if (scaleX !== 1 || scaleY !== 1) {
    input = join(workspace, 'caption-preview.tiff')
    const width = Math.max(1, Math.round((caption.left + mask.info.width) * scaleX) - left)
    const height = Math.max(1, Math.round((caption.top + mask.info.height) * scaleY) - top)
    await fineArtNative(path).resize(width, height, { fit: 'fill', kernel: 'lanczos3', fastShrinkOnLoad: false }).tiff({ compression: 'none' }).toFile(input)
    await rm(path, { force: true })
  }
  return {
    input,
    left,
    top,
    fonts: caption.fonts,
  }
}

async function renderMaster(
  document: FineArtDocument,
  assetPath: string,
  workspace: string,
  resources: string,
  preview?: { maxSize: number, cacheRoot?: string },
) {
  // Cheap header/layout/font checks precede decoding and converting a 160 MP
  // source. The real decoder validates and rehashes the source afterwards.
  const header = await sharp(assetPath, {
    ignoreIcc: true,
    limitInputPixels: FINE_ART_INPUT_PIXELS,
    failOn: 'error',
  }).metadata()
  const layout = calculateFineArtLayout(document, header.autoOrient)
  const fullWidth = Math.max(
    1,
    Math.round((layout.widthMm * document.output.dpi) / 25.4),
  )
  const fullHeight = Math.max(
    1,
    Math.round((layout.heightMm * document.output.dpi) / 25.4),
  )
  if (
    !Number.isSafeInteger(fullWidth * fullHeight)
    || fullWidth * fullHeight > FINE_ART_OUTPUT_PIXELS
    || fullWidth > FINE_ART_MAX_SIDE
    || fullHeight > FINE_ART_MAX_SIDE
  ) {
    throw new Error(
      'Fine Art output exceeds the 100 megapixel / 65535 pixel raster budget; reduce physical size or PPI',
    )
  }
  const factor = preview ? Math.min(1, preview.maxSize / Math.max(fullWidth, fullHeight)) : 1
  const width = Math.max(1, Math.round(fullWidth * factor))
  const height = Math.max(1, Math.round(fullHeight * factor))
  const expanded = expandedImageSize(header.autoOrient, document.crop.rotation)
  if (
    Math.ceil(expanded.width) * Math.ceil(expanded.height)
    > FINE_ART_INPUT_PIXELS
    || expanded.width > FINE_ART_MAX_SIDE
    || expanded.height > FINE_ART_MAX_SIDE
  ) {
    throw new Error(
      'Rotated image bounds exceed the 160 megapixel / 65535 pixel intermediate budget',
    )
  }
  const warnings = [...layout.warnings]
  const scaleX = width / layout.widthMm
  const scaleY = height / layout.heightMm
  const image = pixelRect(layout.image, scaleX, scaleY)
  const plan = buildFineArtMaterialPlan(document, layout)
  const sourcePixels = header.autoOrient.width * header.autoOrient.height
  const sourceFloatBytes = sourcePixels * 16
  const transformedChannels = 4
  const rotatedFloatBytes
    = Math.ceil(expanded.width)
      * Math.ceil(expanded.height)
      * transformedChannels
      * 4
  const photoFloatBytes = image.width * image.height * transformedChannels * 4
  const canvasPixels = width * height
  // Inputs are removed as soon as their next stage is complete. This models
  // the largest pair/stage, rather than pretending the entire job is in RAM.
  const estimatedPeak = Math.max(
    sourcePixels * (header.channels * 2 + 16),
    sourceFloatBytes
    + (document.crop.rotation % 360 ? rotatedFloatBytes : photoFloatBytes),
    document.crop.flipX || document.crop.flipY ? rotatedFloatBytes * 2 : 0,
    rotatedFloatBytes + photoFloatBytes,
    photoFloatBytes + canvasPixels * (plan.afterImage.length ? 40 : 24),
    canvasPixels * 24,
  )
  await ensureFineArtDiskSpace(workspace, preview ? canvasPixels * 64 : estimatedPeak)
  const preparedCaption = await prepareCaption(
    document,
    layout,
    resources,
    fullWidth / layout.widthMm,
    fullHeight / layout.heightMm,
    warnings,
  )
  const cached = preview
    ? await prepareFineArtPreviewSource(
        assetPath,
        document.color,
        document.output.profile,
        workspace,
        preview.cacheRoot,
      )
    : undefined
  const prepared = cached ?? await prepareFineArtSource(
    assetPath,
    document.color,
    document.output.profile,
    workspace,
  )
  try {
    if (
      prepared.source.width !== header.autoOrient.width
      || prepared.source.height !== header.autoOrient.height
    ) {
      throw new Error('Source dimensions changed after render preflight')
    }
    if (!prepared.source.tagged)
      warnings.push('Untagged source was explicitly interpreted as sRGB')
    const base = join(workspace, 'material-base.tiff')
    const sourceLevel = cached && factor < 1
      ? chooseFineArtPreviewLevel(cached.levels, document.crop, image.width, image.height)
      : { path: prepared.linearPath, width: prepared.source.width, height: prepared.source.height, undersampled: false }
    if (sourceLevel.undersampled) {
      warnings.push(document.crop.rotation % 360 && sourceLevel.width < prepared.source.width
        ? '旋转的流畅预览已达到 4096 px 缓存层级；请用校验预览检查深度裁切的原图细节。'
        : '当前裁切的原始像素少于预览像素，图像将被放大；校验预览无法增加原图细节。')
    }
    const photo = await photoRaster(
      document,
      sourceLevel.path,
      workspace,
      image.width,
      image.height,
      !cached,
    )
    await cachedMaterialRaster(
      !!preview,
      base,
      width,
      height,
      layout,
      plan.beforeImage,
      prepared.session,
      plan.background,
    )
    const overlays: Array<{ input: string, left: number, top: number }> = [
      { input: photo.path, left: image.left, top: image.top },
    ]
    if (plan.afterImage.length) {
      const upper = join(workspace, 'material-upper.tiff')
      await cachedMaterialRaster(
        !!preview,
        upper,
        width,
        height,
        layout,
        plan.afterImage,
        prepared.session,
      )
      overlays.push({ input: upper, left: 0, top: 0 })
    }
    const caption = preparedCaption
      ? await captionRaster(
          preparedCaption,
          workspace,
          prepared.session,
          document.caption.color,
          width / fullWidth,
          height / fullHeight,
        )
      : null
    if (caption) {
      overlays.push({
        input: caption.input,
        left: caption.left,
        top: caption.top,
      })
    }
    const path = join(workspace, 'master-linear.tiff')
    await composeLinearScene(base, overlays, path, width, height)
    const consumed = new Set([
      base,
      ...overlays
        .map(overlay => overlay.input)
        .filter((input): input is string => typeof input === 'string'),
    ])
    await Promise.all([...consumed].map(input => rm(input, { force: true })))
    return {
      ...prepared,
      path,
      width,
      height,
      fullWidth,
      fullHeight,
      sourceLevel: { width: sourceLevel.width, height: sourceLevel.height },
      cacheHit: cached?.cacheHit,
      release: cached?.release,
      layout,
      warnings,
      fonts: caption?.fonts ?? [],
      transform: photo.transform,
    }
  }
  catch (error) {
    prepared.session.close()
    await cached?.release()
    throw error
  }
}

async function performRender(
  documentValue: FineArtDocument,
  assetPath: string,
  destination: string | null,
  options: FineArtRenderOptions,
) {
  const started = performance.now()
  const document = validateFineArtDocument(structuredClone(documentValue))
  if (options.previewQuality !== undefined && !['interactive', 'reference'].includes(options.previewQuality))
    throw new Error('Invalid Fine Art preview quality')
  const interactive = !destination && options.previewQuality === 'interactive'
  if (destination && resolve(destination) === resolve(assetPath)) {
    throw new Error(
      'The original image cannot be used as the output destination',
    )
  }
  if (
    options.maxSize !== undefined
    && (!Number.isInteger(options.maxSize)
      || options.maxSize < 1
      || options.maxSize > FINE_ART_PREVIEW_EDGE)
  ) {
    throw new Error('Fine Art preview edge must be between 1 and 1600 pixels')
  }
  if (destination) {
    await assertDistinctDestination(destination, assetPath)
    await ensureFineArtDestination(destination)
  }
  const workspace = await createFineArtWorkspace(options.scratchDir)
  let session: FineArtColorSession | undefined
  let releaseSource: (() => Promise<void>) | undefined
  let temporaryOutput: string | undefined
  try {
    const master = await renderMaster(
      document,
      assetPath,
      workspace,
      options.resources ?? join(process.cwd(), 'resources'),
      interactive ? { maxSize: options.maxSize ?? FINE_ART_PREVIEW_EDGE, cacheRoot: options.previewCacheRoot } : undefined,
    )
    session = master.session
    releaseSource = master.release
    const maximum = destination
      ? undefined
      : (options.maxSize ?? FINE_ART_PREVIEW_EDGE)
    const factor = maximum
      ? Math.min(1, maximum / Math.max(master.width, master.height))
      : 1
    const width = Math.max(1, Math.round(master.width * factor))
    const height = Math.max(1, Math.round(master.height * factor))
    let linearPath = master.path
    if (factor < 1) {
      linearPath = join(workspace, 'preview-linear.tiff')
      // The full-size layout, masks, material and glyphs have already been
      // rendered. Preview changes sampling only; it never recomputes layout.
      await fineArtNative(master.path)
        .resize(width, height, {
          fit: 'fill',
          kernel: 'lanczos3',
          fastShrinkOnLoad: false,
        })
        .tiff({ compression: 'none' })
        .toFile(linearPath)
      await rm(master.path, { force: true })
    }
    const encodedPath = join(workspace, 'encoded-rgb16.tiff')
    const encodedRgb16PixelsSha256 = await encodeFineArtPixels(
      linearPath,
      encodedPath,
      width,
      height,
      document.output.dpi,
      session,
    )
    await rm(linearPath, { force: true })
    const output = destination
      ? document.output
      : { ...document.output, format: 'png' as const, depth: 8 as const }
    temporaryOutput = destination
      ? join(
          dirname(destination),
          `.${basename(destination)}.${randomUUID()}.tmp`,
        )
      : join(workspace, 'preview.png')
    await encodeFineArtFile(encodedPath, output).toFile(temporaryOutput)
    await rm(encodedPath, { force: true })
    const actual = await sharp(temporaryOutput, { ignoreIcc: true }).metadata()
    if (
      actual.width !== width
      || actual.height !== height
      || actual.depth !== (output.depth === 16 ? 'ushort' : 'uchar')
      || !actual.icc
      || sha256(actual.icc) !== session.evidence.outputIccSha256
    ) {
      throw new Error(
        'Encoded output did not preserve the requested dimensions, bit depth or ICC profile',
      )
    }
    if (
      actual.density === undefined
      || Math.abs(actual.density - document.output.dpi) > 1
    ) {
      throw new Error(
        'Encoded output did not preserve the requested pixel density',
      )
    }
    // Rehash the original after rendering; no acknowledged export can quietly
    // refer to a source file modified halfway through the job.
    const sourceSha = interactive
      ? (await inspectFineArtPreviewSource(assetPath)).sourceSha256
      : await hashFineArtFile(assetPath)
    if (sourceSha !== master.source.sourceSha256) {
      throw new Error(
        'Source image changed during rendering; output was not committed',
      )
    }
    const manifest: FineArtRenderManifest = {
      schemaVersion: 1,
      renderer: {
        name: 'poliframe-fine-art',
        version: FINE_ART_RENDERER_VERSION,
      },
      source: master.source,
      settings: document,
      settingsSha256: sha256(stableFineArtJson(document)),
      color: session.evidence,
      transform: master.transform,
      raster: {
        role: destination ? 'export' : 'preview',
        fullWidth: master.fullWidth,
        fullHeight: master.fullHeight,
        width,
        height,
        format: output.format,
        depth: output.depth,
        dpi: document.output.dpi,
        resampling: 'lanczos3-linear-float32',
        sampling: interactive ? FINE_ART_PREVIEW_VERSION : 'full-master-reference',
        sourceLevel: master.sourceLevel,
      },
      fonts: master.fonts,
      libraries: { ...sharp.versions },
      runtime: {
        platform: process.platform,
        architecture: process.arch,
        node: process.versions.node,
        v8: process.versions.v8,
        electron: process.versions.electron ?? null,
      },
      hashes: {
        encodedRgb16PixelsSha256,
        decodedOutputRgb16PixelsSha256: await hashFineArtDecodedPixels(
          temporaryOutput,
          workspace,
        ),
        outputFileSha256: await hashFineArtFile(temporaryOutput),
      },
      warnings: master.warnings,
    }
    const result = {
      width,
      height,
      layout: master.layout,
      warnings: master.warnings,
      manifest,
      elapsedMs: performance.now() - started,
      cacheHit: master.cacheHit,
    }
    if (destination) {
      await rename(temporaryOutput, destination)
      temporaryOutput = undefined
      return { ...result, data: null }
    }
    return { ...result, data: await readFile(temporaryOutput) }
  }
  finally {
    session?.close()
    await releaseSource?.()
    if (temporaryOutput && destination)
      await rm(temporaryOutput, { force: true })
    await rm(workspace, { recursive: true, force: true })
  }
}

export async function renderFineArt(
  document: FineArtDocument,
  assetPath: string,
  options: FineArtRenderOptions = {},
): Promise<FineArtRenderResult> {
  const { data, ...result } = await performRender(
    document,
    assetPath,
    null,
    options,
  )
  if (!data)
    throw new Error('Missing Fine Art preview raster')
  return { ...result, data, mimeType: 'image/png' }
}

export async function exportFineArt(
  document: FineArtDocument,
  assetPath: string,
  destination: string,
  options: Omit<FineArtRenderOptions, 'maxSize'> = {},
): Promise<FineArtExportResult> {
  const { data: _data, ...result } = await performRender(
    document,
    assetPath,
    destination,
    options,
  )
  return result
}
