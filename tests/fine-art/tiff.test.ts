import { Buffer } from 'node:buffer'
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createFineArtTiffWriter, pixelBytes } from '../../src/main/imaging/fine-art-color'
import { openFineArtTiff } from '../../src/main/imaging/fine-art-tiff'

let directory: string
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'poliframe-tiff-test-'))
})
afterAll(async () => {
  await rm(directory, { recursive: true, force: true })
})

function tagOffset(data: Buffer, id: number) {
  const directory = data.readUInt32LE(4)
  const count = data.readUInt16LE(directory)
  for (let i = 0; i < count; i++) {
    const offset = directory + 2 + i * 12
    if (data.readUInt16LE(offset) === id)
      return offset
  }
  throw new Error(`Missing fixture tag ${id}`)
}

async function ushortFixture(name: string, width = 257, height = 259, channels: 3 | 4 = 3) {
  const path = join(directory, name)
  const samples = new Uint16Array(width * height * channels)
  for (let i = 0; i < samples.length; i++)
    samples[i] = (i * 173 + Math.floor(i / channels)) % 65536
  const writer = await createFineArtTiffWriter(path, { width, height, channels, depth: 'ushort' })
  await writer.write(pixelBytes(samples))
  await writer.close()
  return { path, samples, width, height, channels }
}

describe('bounded exact TIFF interchange reads', () => {
  it('preserves RGB16 sample bytes across strip boundaries and in narrow regions', async () => {
    const fixture = await ushortFixture('rgb16.tiff')
    const reader = await openFineArtTiff(fixture.path, { width: fixture.width, height: fixture.height, channels: 3, depth: 'ushort' })
    try {
      const fullWidth = await reader.readRegion({ left: 0, top: 124, width: fixture.width, height: 11 })
      expect(fullWidth).toEqual(pixelBytes(fixture.samples.subarray(124 * fixture.width * 3, 135 * fixture.width * 3)))
      const narrow = await reader.readRegion({ left: 13, top: 251, width: 7, height: 8 })
      const rows = Array.from({ length: 8 }, (_, row) => pixelBytes(fixture.samples.subarray(((251 + row) * fixture.width + 13) * 3, ((251 + row) * fixture.width + 20) * 3)))
      expect(narrow).toEqual(Buffer.concat(rows))
    }
    finally { await reader.close() }
  })

  it('preserves negative, over-one and unassociated-alpha float32 values exactly', async () => {
    const path = join(directory, 'float-rgba.tiff')
    const width = 7
    const height = 259
    const samples = new Float32Array(width * height * 4)
    for (let i = 0; i < samples.length; i += 4) {
      samples[i] = -0.3 - i / 100_000
      samples[i + 1] = 1.2 + i / 100_000
      samples[i + 2] = 0.1234567
      samples[i + 3] = i % 12 === 0 ? 0 : i % 12 === 4 ? 0.5 : 1
    }
    const writer = await createFineArtTiffWriter(path, { width, height, channels: 4, depth: 'float' })
    await writer.write(pixelBytes(samples))
    await writer.close()
    const reader = await openFineArtTiff(path)
    try {
      expect(reader.depth).toBe('float')
      expect(await reader.readRegion({ left: 0, top: 127, width, height: 132 })).toEqual(pixelBytes(samples.subarray(127 * width * 4)))
    }
    finally { await reader.close() }
    // Native intermediate TIFFs must have the same interpretation, too.
    const nativePath = join(directory, 'native-float.tiff')
    await sharp(path, { ignoreIcc: true }).pipelineColourspace('scrgb').toColourspace('scrgb').tiff({ compression: 'none' }).toFile(nativePath)
    const native = await openFineArtTiff(nativePath, { width, height, channels: 4, depth: 'float' })
    try {
      expect(await native.readRegion({ left: 0, top: 254, width, height: 5 })).toEqual(pixelBytes(samples.subarray(254 * width * 4)))
    }
    finally { await native.close() }
  })

  it('supports native RGB16 TIFFs without losing lower sample bits', async () => {
    const fixture = await ushortFixture('native-input.tiff')
    const output = join(directory, 'native-rgb16.tiff')
    await sharp(fixture.path, { ignoreIcc: true }).pipelineColourspace('rgb16').toColourspace('rgb16').tiff({ compression: 'none' }).toFile(output)
    const reader = await openFineArtTiff(output, { depth: 'ushort', channels: 3 })
    try {
      expect(await reader.readRegion({ left: 0, top: 250, width: fixture.width, height: 9 })).toEqual(pixelBytes(fixture.samples.subarray(250 * fixture.width * 3)))
    }
    finally { await reader.close() }
  })

  it('reads late rows with only the requested bytes rather than preceding image rows', async () => {
    const fixture = await ushortFixture('late-row.tiff', 1024, 2048)
    const reader = await openFineArtTiff(fixture.path)
    try {
      const before = reader.bytesRead
      const pixels = await reader.readRegion({ left: 0, top: 2043, width: fixture.width, height: 5 })
      expect(reader.bytesRead - before).toBe(1024 * 5 * 3 * 2)
      expect(reader.bytesRead).toBeLessThan(pixels.byteLength + 4096)
      expect(pixels).toEqual(pixelBytes(fixture.samples.subarray(2043 * fixture.width * 3)))
    }
    finally { await reader.close() }
  })

  it('honors noncontiguous strip offsets', async () => {
    const fixture = await ushortFixture('separated-original.tiff', 11, 260)
    const original = await readFile(fixture.path)
    const offsetsTag = tagOffset(original, 273)
    const countsTag = tagOffset(original, 279)
    const offsetsAt = original.readUInt32LE(offsetsTag + 8)
    const countsAt = original.readUInt32LE(countsTag + 8)
    const count = original.readUInt32LE(offsetsTag + 4)
    const header = Buffer.from(original.subarray(0, original.readUInt32LE(offsetsAt)))
    const parts = [header]
    let nextOffset = header.length
    for (let i = 0; i < count; i++) {
      const start = original.readUInt32LE(offsetsAt + i * 4)
      const length = original.readUInt32LE(countsAt + i * 4)
      const padding = Buffer.alloc(17 + i)
      parts.push(padding)
      nextOffset += padding.length
      header.writeUInt32LE(nextOffset, offsetsAt + i * 4)
      parts.push(original.subarray(start, start + length))
      nextOffset += length
    }
    const path = join(directory, 'separated.tiff')
    await writeFile(path, Buffer.concat(parts))
    const reader = await openFineArtTiff(path)
    try {
      expect(await reader.readRegion({ left: 0, top: 126, width: fixture.width, height: 134 })).toEqual(pixelBytes(fixture.samples.subarray(126 * fixture.width * 3)))
    }
    finally { await reader.close() }
  })

  it('rejects unsupported sample/layout tags and malformed byte ranges', async () => {
    const fixture = await ushortFixture('invalid-base.tiff', 11, 260, 4)
    const original = await readFile(fixture.path)
    const mutations: Array<[string, (data: Buffer) => void, RegExp]> = [
      ['big-endian', data => data.write('MM'), /little-endian/],
      ['compressed', data => data.writeUInt16LE(8, tagOffset(data, 259) + 8), /uncompressed/],
      ['planar', data => data.writeUInt16LE(2, tagOffset(data, 284) + 8), /interleaved/],
      ['associated-alpha', data => data.writeUInt16LE(1, tagOffset(data, 338) + 8), /unassociated alpha/],
      ['oversized-count', data => data.writeUInt32LE(0xFFFFFFFF, tagOffset(data, 273) + 4), /tag 273/],
      ['bad-offset', data => data.writeUInt32LE(data.length + 1, data.readUInt32LE(tagOffset(data, 273) + 8)), /offset is invalid/],
      ['short-strip', data => data.writeUInt32LE(1, data.readUInt32LE(tagOffset(data, 279) + 8)), /byte count/],
      ['directory-overlap', data => data.writeUInt32LE(8, data.readUInt32LE(tagOffset(data, 273) + 8)), /overlap directory/],
      ['extra-image', data => data.writeUInt32LE(8, data.readUInt32LE(4) + 2 + data.readUInt16LE(data.readUInt32LE(4)) * 12), /exactly one/],
    ]
    for (const [name, mutate, message] of mutations) {
      const data = Buffer.from(original)
      mutate(data)
      const path = join(directory, `invalid-${name}.tiff`)
      await writeFile(path, data)
      await expect(openFineArtTiff(path)).rejects.toThrow(message)
    }
    await expect(openFineArtTiff(fixture.path, { depth: 'float' })).rejects.toThrow(/does not match/)
    const truncated = join(directory, 'truncated.tiff')
    await writeFile(truncated, original.subarray(0, original.length - 1))
    await expect(openFineArtTiff(truncated)).rejects.toThrow(/offset is invalid/)
  })

  it('bounds allocations and fails on truncation after opening or reading a closed reader', async () => {
    const fixture = await ushortFixture('bounds.tiff', 1024, 3072)
    const reader = await openFineArtTiff(fixture.path)
    await expect(reader.readRegion({ left: -1, top: 0, width: 1, height: 1 })).rejects.toThrow(/Invalid/)
    await expect(reader.readRegion({ left: 0, top: 0, width: 1024, height: 3072 })).rejects.toThrow(/16 MiB/)
    const file = await open(fixture.path, 'r+')
    await file.truncate(4096)
    await file.close()
    await expect(reader.readRegion({ left: 0, top: 3071, width: 1024, height: 1 })).rejects.toThrow(/Truncated/)
    await reader.close()
    await reader.close()
    await expect(reader.readRegion({ left: 0, top: 0, width: 1, height: 1 })).rejects.toThrow(/closed/)
  })
})
