import type { Buffer } from 'node:buffer'
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, expect, it } from 'vitest'
import {
  createFineArtTiffWriter,
  fineArtProfiles,
  pixelBytes,
  renderSourcePreview,
} from '../src/main/imaging/fine-art-color'
import {
  exportFineArt,
  renderFineArt,
} from '../src/main/imaging/fine-art-renderer'
import { defaultFineArtDocument } from '../src/shared/fine-art'

let directory: string
let source: string
const width = 1024
const height = 128
const samples = Uint16Array.from(
  { length: width * height * 3 },
  (_, i) => (Math.floor(i / 3) % width) * 64,
)

function documentForPixels(w = width, h = height) {
  const doc = defaultFineArtDocument()
  doc.output = {
    ...doc.output,
    purpose: 'print',
    format: 'tiff',
    depth: 16,
    profile: 'srgb',
    dpi: 300,
  }
  doc.page = {
    preset: 'custom',
    widthMm: (w * 25.4) / 300,
    heightMm: (h * 25.4) / 300,
    marginsMm: { top: 0, right: 0, bottom: 0, left: 0 },
  }
  doc.mount = {
    style: 'paper',
    paperBorderMm: { top: 0, right: 0, bottom: 0, left: 0 },
    overlapMm: 0,
    floatGapMm: 0,
  }
  doc.frame.enabled = false
  doc.presentation.paddingMm = 0
  return doc
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'poliframe-render-test-'))
  source = join(directory, 'ramp16.tiff')
  const profiles = await fineArtProfiles()
  const writer = await createFineArtTiffWriter(source, {
    width,
    height,
    channels: 3,
    depth: 'ushort',
    icc: profiles.srgb,
  })
  await writer.write(pixelBytes(samples))
  await writer.close()
})
afterAll(async () => {
  await rm(directory, { recursive: true, force: true })
})

async function raw16(path: string | Buffer) {
  return sharp(path, { ignoreIcc: true })
    .pipelineColourspace('rgb16')
    .toColourspace('rgb16')
    .raw({ depth: 'ushort' })
    .toBuffer()
}

for (const [format, depth] of [
  ['jpeg', 8],
  ['png', 8],
  ['png', 16],
  ['tiff', 16],
] as const) {
  it(`writes actual ${format} ${depth}-bit pixels, exact ICC and 300 PPI`, async () => {
    const doc = documentForPixels()
    doc.output.format = format
    doc.output.depth = depth
    const destination = join(directory, `format-${format}-${depth}.${format}`)
    const result = await exportFineArt(doc, source, destination)
    const metadata = await sharp(destination).metadata()
    expect(metadata.width).toBe(width)
    expect(metadata.height).toBe(height)
    expect(metadata.depth).toBe(depth === 16 ? 'ushort' : 'uchar')
    expect(Math.abs(metadata.density! - 300)).toBeLessThanOrEqual(1)
    expect(metadata.icc?.equals((await fineArtProfiles()).srgb)).toBe(true)
    expect(result.manifest.raster.depth).toBe(depth)
    if (depth === 16) {
      const raw = await raw16(destination)
      const values = Array.from({ length: width }, (_, i) =>
        raw.readUInt16LE(i * 6))
      expect(new Set(values).size).toBeGreaterThan(1000)
      for (let x = 0; x < width; x++)
        expect(Math.abs(values[x]! - x * 64)).toBeLessThanOrEqual(4)
      expect(result.manifest.hashes.decodedOutputRgb16PixelsSha256).toBe(
        result.manifest.hashes.encodedRgb16PixelsSha256,
      )
    }
  })
}

it('generates identical decoded pixels, file bytes and manifests on repeated renders', async () => {
  const doc = documentForPixels()
  doc.output.format = 'png'
  const first = join(directory, 'repeat-a.png')
  const second = join(directory, 'repeat-b.png')
  const a = await exportFineArt(doc, source, first)
  const b = await exportFineArt(doc, source, second)
  expect(await readFile(first)).toEqual(await readFile(second))
  expect(a.manifest).toEqual(b.manifest)
  expect(JSON.stringify(a.manifest)).not.toContain(directory)
})

it('full-size preview agrees exactly with export quantized for display, and reduced preview retains the layout', async () => {
  const doc = documentForPixels()
  const destination = join(directory, 'preview-reference.tiff')
  const exported = await exportFineArt(doc, source, destination)
  const full = await renderFineArt(doc, source, { maxSize: 1600 })
  const expected = await sharp(destination, { ignoreIcc: true })
    .keepIccProfile()
    .pipelineColourspace('rgb16')
    .toColourspace('srgb')
    .raw()
    .toBuffer()
  const shown = await sharp(full.data, { ignoreIcc: true }).raw().toBuffer()
  expect(shown).toEqual(expected)
  const small = await renderFineArt(doc, source, { maxSize: 256 })
  expect(small.layout).toEqual(exported.layout)
  expect(small.manifest.raster.fullWidth).toBe(width)
  expect(small.width).toBe(256)
  const referencePreview = await renderSourcePreview(
    destination,
    'reject',
    256,
  )
  const reference = await sharp(referencePreview, { ignoreIcc: true })
    .raw()
    .toBuffer()
  const actual = await sharp(small.data, { ignoreIcc: true }).raw().toBuffer()
  expect(actual.length).toBe(reference.length)
  for (let i = 0; i < actual.length; i++)
    expect(Math.abs(actual[i]! - reference[i]!)).toBeLessThanOrEqual(1)
})

it('downsizing a black/white photograph averages energy in linear light', async () => {
  const input = join(directory, 'black-white.tiff')
  const writer = await createFineArtTiffWriter(input, {
    width,
    height,
    channels: 3,
    depth: 'ushort',
    icc: (await fineArtProfiles()).srgb,
  })
  const pixels = Uint16Array.from({ length: width * height * 3 }, (_, i) =>
    Math.floor(i / 3) % 2 ? 65535 : 0)
  await writer.write(pixelBytes(pixels))
  await writer.close()
  const preview = await renderFineArt(documentForPixels(), input, {
    maxSize: 1,
  })
  const raw = await sharp(preview.data, { ignoreIcc: true }).raw().toBuffer()
  for (const value of raw) {
    expect(value).toBeGreaterThanOrEqual(186)
    expect(value).toBeLessThanOrEqual(189)
  }
})

it('composites transparent black over white in linear light without dark gamma-space halos', async () => {
  const input = join(directory, 'half-alpha.tiff')
  const writer = await createFineArtTiffWriter(input, {
    width,
    height,
    channels: 4,
    depth: 'ushort',
    icc: (await fineArtProfiles()).srgb,
  })
  const pixels = Uint16Array.from({ length: width * height * 4 }, (_, i) =>
    i % 4 === 3 ? 32768 : 0)
  await writer.write(pixelBytes(pixels))
  await writer.close()
  const destination = join(directory, 'half-alpha-output.tiff')
  await exportFineArt(documentForPixels(), input, destination)
  const data = await raw16(destination)
  const expected = Math.round(
    (1.055 * (1 - 32768 / 65535) ** (1 / 2.4) - 0.055) * 65535,
  )
  for (let i = 0; i < 3; i++) {
    expect(Math.abs(data.readUInt16LE(i * 2) - expected)).toBeLessThanOrEqual(
      8,
    )
  }
})

it('print output excludes simulated paper tint, texture, frame and shadows', async () => {
  const a = documentForPixels()
  a.page.marginsMm = { top: 2, bottom: 2, left: 2, right: 2 }
  const b = structuredClone(a)
  b.paper.color = '#aa0044'
  b.mat.color = '#0022ff'
  b.frame.enabled = true
  b.presentation.textures = true
  b.presentation.shadows = true
  b.presentation.seed = 999
  b.paper.texture = 1
  b.frame.widthMm = 40
  const pathA = join(directory, 'print-a.tiff')
  const pathB = join(directory, 'print-b.tiff')
  const first = await exportFineArt(a, source, pathA)
  const second = await exportFineArt(b, source, pathB)
  expect(first.manifest.hashes.decodedOutputRgb16PixelsSha256).toBe(
    second.manifest.hashes.decodedOutputRgb16PixelsSha256,
  )
  const data = await raw16(pathA)
  expect(data.readUInt16LE(0)).toBeGreaterThan(65525)
})

it('renders fixed bundled CJK fallback and records font hashes, rejecting missing glyphs', async () => {
  const doc = documentForPixels()
  doc.page.widthMm = 100
  doc.page.heightMm = 70
  doc.output.dpi = 72
  doc.caption.enabled = true
  doc.caption.fields = ['title', 'film']
  doc.metadata.title = '航空工业档案 · 航空機'
  doc.metadata.film = 'Kodak Aerocolor IV 2460'
  const output = await renderFineArt(doc, source, { maxSize: 300 })
  expect(output.manifest.fonts.map(font => font.family)).toEqual([
    'Geist Mono',
    'Noto Sans CJK SC',
  ])
  expect(output.manifest.fonts.every(font => font.sha256.length === 64)).toBe(
    true,
  )
  doc.metadata.title = '\u{10FFFF}'
  await expect(renderFineArt(doc, source, { maxSize: 300 })).rejects.toThrow(
    /U\+10FFFF/,
  )
})

it('keeps existing output and source untouched on a failed export, cleaning temporary outputs', async () => {
  const destination = join(directory, 'existing.png')
  await writeFile(destination, 'existing-output')
  const doc = documentForPixels()
  doc.caption.enabled = true
  doc.caption.fields = ['title']
  doc.metadata.title = 'Unsupported font'
  doc.caption.fontFamily = 'Unknown system font'
  await expect(exportFineArt(doc, source, destination)).rejects.toThrow(/font/)
  expect(await readFile(destination, 'utf8')).toBe('existing-output')
  expect(
    (await readdir(directory)).some(name =>
      name.startsWith('.existing.png.'),
    ),
  ).toBe(false)
  await expect(
    exportFineArt(documentForPixels(), source, source),
  ).rejects.toThrow(/original image/)
})

it('rejects a destination reaching the original through a symlinked parent folder', async () => {
  const alias = join(directory, 'source-folder-alias')
  await symlink(directory, alias, 'junction')
  const original = await readFile(source)
  await expect(exportFineArt(documentForPixels(), source, join(alias, 'ramp16.tiff'))).rejects.toThrow(/原始照片/)
  expect(await readFile(source)).toEqual(original)
})

it('preserves saturated P3 and rotation brightness through floating geometry and final P3 encoding', async () => {
  const input = join(directory, 'p3-saturated.tiff')
  const profiles = await fineArtProfiles()
  const pixels = Uint16Array.from({ length: 240 * 160 * 3 }, (_, i) =>
    i % 3 === 1 ? 65535 : 0)
  const writer = await createFineArtTiffWriter(input, {
    width: 240,
    height: 160,
    channels: 3,
    depth: 'ushort',
    icc: profiles.p3,
  })
  await writer.write(pixelBytes(pixels))
  await writer.close()
  const doc = documentForPixels(240, 160)
  doc.output.profile = 'p3'
  for (const angle of [0, 7]) {
    doc.crop.rotation = angle
    const output = join(directory, `p3-saturated-output-${angle}.tiff`)
    await exportFineArt(doc, input, output)
    expect((await sharp(output).metadata()).icc?.equals(profiles.p3)).toBe(
      true,
    )
    const bytes = await raw16(output)
    const centre = (80 * 240 + 120) * 6
    for (let i = 0; i < 3; i++) {
      expect(
        Math.abs(bytes.readUInt16LE(centre + i * 2) - pixels[i]!),
      ).toBeLessThanOrEqual(3)
    }
  }
})

it('blends transparent saturated P3 without clipping its negative working-space channels', async () => {
  const input = join(directory, 'p3-half-alpha.tiff')
  const writer = await createFineArtTiffWriter(input, {
    width: 240,
    height: 160,
    channels: 4,
    depth: 'ushort',
    icc: (await fineArtProfiles()).p3,
  })
  const pixels = Uint16Array.from({ length: 240 * 160 * 4 }, (_, i) =>
    i % 4 === 1 ? 65535 : i % 4 === 3 ? 32768 : 0)
  await writer.write(pixelBytes(pixels))
  await writer.close()
  const doc = documentForPixels(240, 160)
  doc.output.profile = 'p3'
  const output = join(directory, 'p3-half-alpha-output.tiff')
  await exportFineArt(doc, input, output)
  const bytes = await raw16(output)
  // Display P3 uses the sRGB transfer curve. In linear P3, half green over
  // white is [1-alpha, 1, 1-alpha], regardless of its negative scRGB components.
  const component = Math.round(
    (1.055 * (1 - 32768 / 65535) ** (1 / 2.4) - 0.055) * 65535,
  )
  const expected = [component, 65535, component]
  for (let i = 0; i < 3; i++) {
    expect(
      Math.abs(bytes.readUInt16LE(i * 2) - expected[i]!),
    ).toBeLessThanOrEqual(8)
  }
})

it('records the actual native rotation interpolation and post-rotation crop pixels', async () => {
  const doc = documentForPixels()
  doc.crop.rotation = 12
  doc.crop.flipX = true
  doc.crop.rect = { x: 0.03, y: 0.02, width: 0.94, height: 0.96 }
  const preview = await renderFineArt(doc, source, { maxSize: 256 })
  expect(preview.manifest.transform.rotation).toBe(
    'libvips-bilinear-linear-float32',
  )
  expect(preview.manifest.transform.expandedHeight).toBeGreaterThan(height)
  expect(preview.manifest.transform.cropPixels.left).toBeGreaterThan(0)
  expect(preview.manifest.transform.cropPixels.top).toBeGreaterThan(0)
  expect(preview.manifest.raster.resampling).toBe('lanczos3-linear-float32')
})

it('rejects an oversized raster in preflight and removes the job workspace', async () => {
  const scratch = await mkdtemp(join(directory, 'scratch-'))
  const doc = documentForPixels()
  doc.page.widthMm = 2000
  doc.page.heightMm = 2000
  doc.output.dpi = 1200
  await expect(
    renderFineArt(doc, source, { scratchDir: scratch }),
  ).rejects.toThrow(/100 megapixel/)
  expect(await readdir(scratch)).toEqual([])
})
