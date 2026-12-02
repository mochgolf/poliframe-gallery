import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createFineArtTiffWriter, fineArtProfiles, pixelBytes } from '../../src/main/imaging/fine-art-color'
import { exportFineArt, renderFineArt } from '../../src/main/imaging/fine-art-renderer'
import { defaultFineArtDocument } from '../../src/shared/fine-art'

let directory: string
let source: string
let cache: string
const width = 1200
const height = 800

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'fine-art-preview-contract-'))
  source = join(directory, 'source.tiff')
  cache = join(directory, 'cache')
  const writer = await createFineArtTiffWriter(source, { width, height, channels: 3, depth: 'ushort', icc: (await fineArtProfiles()).p3 })
  for (let row = 0; row < height; row++) {
    const values = new Uint16Array(width * 3)
    for (let x = 0; x < width; x++) {
      values[x * 3] = Math.round(x * 65535 / (width - 1))
      values[x * 3 + 1] = Math.round(row * 65535 / (height - 1))
      values[x * 3 + 2] = 10000
    }
    await writer.write(pixelBytes(values))
  }
  await writer.close()
})
afterAll(async () => {
  await rm(directory, { recursive: true, force: true })
})

function document() {
  const doc = defaultFineArtDocument()
  doc.page.widthMm = 150
  doc.page.heightMm = 115
  doc.page.preset = 'custom'
  doc.page.marginsMm = { left: 12, right: 12, top: 12, bottom: 25 }
  doc.output.dpi = 96
  doc.output.profile = 'p3'
  doc.output.format = 'tiff'
  doc.output.depth = 16
  return doc
}

it('interactive cache hits retain exact bytes, physical layout, source identity and color evidence', async () => {
  const doc = document()
  const options = { maxSize: 256, previewQuality: 'interactive' as const, previewCacheRoot: cache }
  const first = await renderFineArt(doc, source, options)
  const warm = await renderFineArt(doc, source, options)
  const reference = await renderFineArt(doc, source, { maxSize: 256, previewQuality: 'reference' })
  expect(first.cacheHit).toBe(false)
  expect(warm.cacheHit).toBe(true)
  expect(warm.data.equals(first.data)).toBe(true)
  expect(warm.manifest).toEqual(first.manifest)
  expect(first.layout).toEqual(reference.layout)
  expect(first.manifest.source).toEqual(reference.manifest.source)
  expect(first.manifest.color).toEqual(reference.manifest.color)
  expect(first.manifest.raster.sampling).toBe('linear-pyramid-v1')
  expect(reference.manifest.raster.sampling).toBe('full-master-reference')
  expect(first.manifest.raster.fullWidth).toBe(reference.manifest.raster.fullWidth)
  expect((await sharp(first.data).metadata()).icc).toEqual((await fineArtProfiles()).p3)
  expect(JSON.stringify(first.manifest)).not.toContain(directory)
  const changed = structuredClone(doc)
  changed.mat.color = '#20252a'
  const dark = await renderFineArt(changed, source, options)
  expect(dark.data.equals(first.data)).toBe(false)
  const restored = await renderFineArt(doc, source, options)
  expect(restored.data.equals(first.data)).toBe(true)
})

it('shapes identical final-size caption fonts before reducing the interactive raster', async () => {
  const doc = document()
  doc.caption.enabled = true
  doc.metadata.title = '北京-1 · 8×10'
  const options = { maxSize: 256, previewCacheRoot: cache }
  const interactive = await renderFineArt(doc, source, { ...options, previewQuality: 'interactive' })
  const reference = await renderFineArt(doc, source, { ...options, previewQuality: 'reference' })
  expect(interactive.manifest.fonts).toEqual(reference.manifest.fonts)
  expect(interactive.layout.caption).toEqual(reference.layout.caption)
  expect(interactive.warnings).toEqual(reference.warnings)
  const fullInteractive = await renderFineArt(doc, source, { ...options, maxSize: 1600, previewQuality: 'interactive' })
  const fullReference = await renderFineArt(doc, source, { maxSize: 1600, previewQuality: 'reference' })
  expect(fullInteractive.data.equals(fullReference.data)).toBe(true)
})

it('exports bypass preview caches and remain byte-identical even with a damaged cached source', async () => {
  const doc = document()
  const a = join(directory, 'export-a.tiff')
  const b = join(directory, 'export-b.tiff')
  const first = await exportFineArt(doc, source, a)
  const entry = (await readdir(cache)).find(name => name.startsWith('entry-'))!
  await writeFile(join(cache, entry, 'source-linear32.tiff'), 'damaged preview, never an export source')
  const second = await exportFineArt(doc, source, b, { previewQuality: 'interactive', previewCacheRoot: cache })
  expect(second.manifest.raster.sampling).toBe('full-master-reference')
  expect(second.manifest.hashes).toEqual(first.manifest.hashes)
  expect(await readFile(b)).toEqual(await readFile(a))
  const rebuilt = await renderFineArt(doc, source, { maxSize: 256, previewQuality: 'interactive', previewCacheRoot: cache })
  expect(rebuilt.cacheHit).toBe(false)
})
