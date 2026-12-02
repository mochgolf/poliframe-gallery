import { Buffer } from 'node:buffer'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createFineArtColorSession,
  createFineArtTiffWriter,
  ensureFineArtDiskSpace,
  fineArtNative,
  fineArtProfiles,
  inspectFineArtSource,
  pixelBytes,
  prepareFineArtSource,
  renderSourcePreview,
  viewFloat,
} from '../src/main/imaging/fine-art-color'

let directory: string
const settings = {
  untaggedPolicy: 'reject',
  intent: 'relative-colorimetric',
  blackPointCompensation: true,
} as const
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'poliframe-color-test-'))
})
afterAll(async () => {
  await rm(directory, { recursive: true, force: true })
})

describe('explicit LittleCMS colour pipeline', () => {
  it('rejects untagged images unless sRGB was explicitly assumed', async () => {
    await expect(
      createFineArtColorSession(null, settings, 'srgb'),
    ).rejects.toThrow(/Assume sRGB/)
    const session = await createFineArtColorSession(
      null,
      { ...settings, untaggedPolicy: 'assume-srgb' },
      'srgb',
    )
    try {
      expect(session.evidence.inputProfile).toBe('explicit-assumed-srgb')
    }
    finally {
      session.close()
    }
  })

  it('matches the sRGB transfer function and blends half white in linear light', async () => {
    const profiles = await fineArtProfiles()
    const session = await createFineArtColorSession(
      profiles.srgb,
      settings,
      'srgb',
    )
    try {
      const mid = session.toWorking(new Uint16Array([32768, 32768, 32768]), 3)
      const expectedLinear = ((32768 / 65535 + 0.055) / 1.055) ** 2.4
      for (const value of mid)
        expect(Math.abs(value - expectedLinear)).toBeLessThan(0.0002)
      const encoded = session.fromWorking(new Float32Array([0.5, 0.5, 0.5]))
      const expectedCode = Math.round(
        (1.055 * 0.5 ** (1 / 2.4) - 0.055) * 65535,
      )
      for (const value of encoded)
        expect(Math.abs(value - expectedCode)).toBeLessThanOrEqual(8)
      expect(encoded[0]).toBeGreaterThan(48000)
    }
    finally {
      session.close()
    }
  })

  it('retains out-of-sRGB P3 colours as negative / over-one float values and roundtrips them', async () => {
    const profiles = await fineArtProfiles()
    const session = await createFineArtColorSession(
      profiles.p3,
      settings,
      'p3',
    )
    try {
      const pixels = new Uint16Array([0, 65535, 0, 65535, 0, 0, 0, 0, 65535])
      const linear = session.toWorking(pixels, 3)
      expect(linear.some(value => value < -0.02)).toBe(true)
      expect(linear.some(value => value > 1.02)).toBe(true)
      const result = session.fromWorking(linear)
      result.forEach((value, i) =>
        expect(Math.abs(value - pixels[i]!)).toBeLessThanOrEqual(3),
      )
    }
    finally {
      session.close()
    }
  })

  it('preserves 4096 distinct 16-bit levels without an 8-bit intermediary', async () => {
    const profiles = await fineArtProfiles()
    const session = await createFineArtColorSession(
      profiles.srgb,
      settings,
      'srgb',
    )
    try {
      const pixels = Uint16Array.from(
        { length: 4096 * 3 },
        (_, i) => Math.floor(i / 3) * 16,
      )
      const result = session.fromWorking(session.toWorking(pixels, 3))
      expect(
        new Set(Array.from(result).filter((_, i) => i % 3 === 0)).size,
      ).toBeGreaterThan(4000)
      result.forEach((value, i) =>
        expect(Math.abs(value - pixels[i]!)).toBeLessThanOrEqual(3),
      )
    }
    finally {
      session.close()
    }
  })

  it('rejects malformed profiles, excessive conversion blocks and nonopaque output', async () => {
    await expect(
      createFineArtColorSession(Buffer.from('not an ICC'), settings, 'srgb'),
    ).rejects.toThrow(/ICC/)
    const session = await createFineArtColorSession(
      null,
      { ...settings, untaggedPolicy: 'assume-srgb' },
      'srgb',
    )
    try {
      expect(() => session.toWorking(new Uint16Array(65537 * 3), 3)).toThrow(
        /budget/,
      )
      expect(() =>
        session.fromWorking(new Float32Array([0.1, 0.2, 0.3, 0.5]), 4),
      ).toThrow(/opaque/)
      expect(() =>
        session.fromWorking(new Float32Array([Number.NaN, 0, 0])),
      ).toThrow(/Non-finite/)
    }
    finally {
      session.close()
    }
  })
})

it('uses genuine float32 TIFF intermediates without clipping negative or bright values', async () => {
  const path = join(directory, 'unbounded-float.tiff')
  const samples = new Float32Array([
    -0.2,
    0.5,
    1.5,
    0.1234567,
    0.8765432,
    2.25,
  ])
  const writer = await createFineArtTiffWriter(path, {
    width: 2,
    height: 1,
    channels: 3,
    depth: 'float',
  })
  await writer.write(pixelBytes(samples))
  await writer.close()
  const metadata = await sharp(path).metadata()
  expect(metadata.depth).toBe('float')
  expect(metadata.space).toBe('scrgb')
  const raw = await fineArtNative(path).raw({ depth: 'float' }).toBuffer()
  expect(Array.from(viewFloat(raw))).toEqual(Array.from(samples))
})

it('decodes tagged RGB16 without Sharp implicit P3 conversion and thumbnails through the same CMS', async () => {
  const profiles = await fineArtProfiles()
  const path = join(directory, 'tagged16.tiff')
  const pixels = new Uint16Array([12000, 23000, 34000, 45000, 56000, 64000])
  const writer = await createFineArtTiffWriter(path, {
    width: 2,
    height: 1,
    channels: 3,
    depth: 'ushort',
    icc: profiles.srgb,
  })
  await writer.write(pixelBytes(pixels))
  await writer.close()
  const inspected = await inspectFineArtSource(path)
  expect(inspected.tagged).toBe(true)
  expect(inspected.depth).toBe('ushort')
  const work = await mkdtemp(join(directory, 'prepared-'))
  const prepared = await prepareFineArtSource(path, settings, 'srgb', work)
  try {
    const raw = viewFloat(
      await fineArtNative(prepared.linearPath)
        .raw({ depth: 'float' })
        .toBuffer(),
    )
    const result = prepared.session.fromWorking(raw, 4)
    result.forEach((value, i) =>
      expect(Math.abs(value - pixels[i]!)).toBeLessThanOrEqual(4),
    )
  }
  finally {
    prepared.session.close()
  }
  const preview = await renderSourcePreview(path, 'reject', 20)
  const metadata = await sharp(preview).metadata()
  expect(metadata.width).toBe(2)
  expect(metadata.icc?.equals(profiles.srgb)).toBe(true)
})

it('does not substitute an assumed profile during source preview', async () => {
  const path = join(directory, 'untagged.png')
  await sharp({
    create: { width: 3, height: 2, channels: 3, background: '#53788c' },
  })
    .png()
    .toFile(path)
  await expect(renderSourcePreview(path, 'reject', 20)).rejects.toThrow(
    /Assume sRGB/,
  )
  const preview = await renderSourcePreview(path, 'assume-srgb', 20)
  expect((await sharp(preview).metadata()).icc).toBeDefined()
  const invalid = join(directory, 'invalid.jpg')
  await writeFile(invalid, 'not an image')
  await expect(inspectFineArtSource(invalid)).rejects.toThrow()
})

it('rejects a storage estimate larger than the scratch filesystem without allocating it', async () => {
  await expect(
    ensureFineArtDiskSpace(directory, Number.MAX_SAFE_INTEGER),
  ).rejects.toThrow(/Insufficient temporary disk space/)
})
