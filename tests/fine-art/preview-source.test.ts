import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createFineArtTiffWriter,
  fineArtProfiles,
  pixelBytes,
  viewFloat,
} from '../../src/main/imaging/fine-art-color'
import {
  chooseFineArtPreviewLevel,
  prepareFineArtPreviewSource,
} from '../../src/main/imaging/fine-art-preview-source'
import { openFineArtTiff } from '../../src/main/imaging/fine-art-tiff'
import { defaultFineArtDocument } from '../../src/shared/fine-art'

let directory: string
let source: string
let workspace: string
let cacheRoot: string
const width = 1280
const height = 64
const settings = defaultFineArtDocument().color

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'poliframe-preview-source-test-'))
  workspace = join(directory, 'work')
  cacheRoot = join(directory, 'cache')
  await mkdir(workspace)
  source = join(directory, 'p3-red16.tiff')
  const writer = await createFineArtTiffWriter(source, { width, height, channels: 3, depth: 'ushort', icc: (await fineArtProfiles()).p3 })
  const samples = new Uint16Array(width * height * 3)
  for (let i = 0; i < samples.length; i += 3)
    samples[i] = 65535
  await writer.write(pixelBytes(samples))
  await writer.close()
})
afterAll(async () => {
  await rm(directory, { recursive: true, force: true })
})

describe('linear source preview pyramid', () => {
  it('retains P3 negative and over-one linear values in its reduced float cache', async () => {
    const prepared = await prepareFineArtPreviewSource(source, settings, 'srgb', workspace, cacheRoot)
    try {
      expect(prepared.source.depth).toBe('ushort')
      expect(prepared.levels.map(level => level.width)).toEqual([1024, 1280])
      for (const level of prepared.levels) {
        const reader = await openFineArtTiff(level.path, { channels: 4, depth: 'float', width: level.width, height: level.height })
        try {
          const values = viewFloat(await reader.readRegion({ left: 32, top: 20, width: 16, height: 1 }))
          for (let i = 0; i < values.length; i += 4) {
            expect(values[i]).toBeGreaterThan(1.1)
            expect(values[i + 1]).toBeLessThan(-0.01)
            expect(values[i + 2]).toBeLessThan(-0.005)
            expect(values[i + 3]).toBeCloseTo(1, 6)
          }
        }
        finally { await reader.close() }
      }
    }
    finally {
      prepared.session.close()
      await prepared.release()
    }
  })

  it('reuses the working source across output profiles but invalidates changed transform settings', async () => {
    const first = await prepareFineArtPreviewSource(source, settings, 'srgb', workspace, cacheRoot)
    const key = first.key
    first.session.close()
    await first.release()
    const warm = await prepareFineArtPreviewSource(source, settings, 'p3', workspace, cacheRoot)
    try {
      expect(warm.key).toBe(key)
      expect(warm.cacheHit).toBe(true)
      expect(warm.session.evidence.outputProfile).toBe('p3')
    }
    finally {
      warm.session.close()
      await warm.release()
    }
    const changed = await prepareFineArtPreviewSource(source, { ...settings, intent: 'perceptual' }, 'p3', workspace, cacheRoot)
    try {
      expect(changed.key).not.toBe(key)
      expect(changed.cacheHit).toBe(false)
      expect(changed.session.evidence.intent).toBe('perceptual')
    }
    finally {
      changed.session.close()
      await changed.release()
    }
  })

  it('invalidates a source replaced at the same path', async () => {
    const before = await prepareFineArtPreviewSource(source, settings, 'srgb', workspace, cacheRoot)
    const beforeKey = before.key
    const beforeHash = before.source.sourceSha256
    before.session.close()
    await before.release()
    await rm(source)
    const writer = await createFineArtTiffWriter(source, { width, height, channels: 3, depth: 'ushort', icc: (await fineArtProfiles()).p3 })
    const green = new Uint16Array(width * height * 3)
    for (let i = 0; i < green.length; i += 3)
      green[i + 1] = 65535
    await writer.write(pixelBytes(green))
    await writer.close()
    const after = await prepareFineArtPreviewSource(source, settings, 'srgb', workspace, cacheRoot)
    try {
      expect(after.key).not.toBe(beforeKey)
      expect(after.source.sourceSha256).not.toBe(beforeHash)
      expect(after.cacheHit).toBe(false)
    }
    finally {
      after.session.close()
      await after.release()
    }
  })
})

describe('viewport-driven source level selection', () => {
  const levels = [1024, 2048, 4096, 11648].map(width => ({ file: `level-${width}.tiff`, path: `level-${width}.tiff`, width, height: width * 3 / 4 }))
  it('uses a small level for the overview and the original for a deep unrotated crop', () => {
    const crop = defaultFineArtDocument().crop
    expect(chooseFineArtPreviewLevel(levels, crop, 500, 350).width).toBe(1024)
    const deepCrop = { ...crop, rect: { x: 0.5, y: 0.5, width: 0.1, height: 0.1 } }
    expect(chooseFineArtPreviewLevel(levels, deepCrop, 700, 500).width).toBe(11648)
    expect(chooseFineArtPreviewLevel(levels, deepCrop, 1400, 1000).undersampled).toBe(true)
  })
  it('budgets rotated processing and reports insufficient detail using the rotated dimensions', () => {
    const crop = { ...defaultFineArtDocument().crop, rotation: 90 }
    const panorama = [1024, 2048, 4096, 11648].map(width => ({ file: `${width}.tiff`, path: `${width}.tiff`, width, height: width / 4 }))
    const rotated = chooseFineArtPreviewLevel(panorama, crop, 500, 2000)
    expect(rotated.width).toBe(4096)
    // The selected landscape raster becomes 1024 × 4096 after rotation.
    expect(rotated.undersampled).toBe(false)
    const deep = { ...crop, rect: { x: 0, y: 0, width: 0.1, height: 0.1 } }
    expect(chooseFineArtPreviewLevel(panorama, deep, 500, 2000).undersampled).toBe(true)
  })
})
