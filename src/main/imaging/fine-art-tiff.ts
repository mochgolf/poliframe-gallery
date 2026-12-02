import { Buffer } from 'node:buffer'
import { open } from 'node:fs/promises'
import { endianness } from 'node:os'

/**
 * This reader is only for our decoded, uncompressed interchange rasters.
 * Source containers still go through Sharp's decoder and ICC validation.
 */
export interface FineArtTiffInfo {
  width: number
  height: number
  channels: 3 | 4
  depth: 'float' | 'ushort'
}

export interface FineArtTiffRegion {
  left: number
  top: number
  width: number
  height: number
}

export interface FineArtTiffReader extends FineArtTiffInfo {
  /** Bytes actually read, including the bounded TIFF directory. */
  readonly bytesRead: number
  readRegion: (region: FineArtTiffRegion) => Promise<Buffer>
  close: () => Promise<void>
}

export const FINE_ART_TIFF_REGION_BYTES = 16 * 1024 ** 2
const MAX_DIRECTORY_ENTRIES = 256
const MAX_DIRECTORY_BYTES = 2 * 1024 ** 2
const MAX_SIDE = 65_535

interface DirectoryEntry {
  type: number
  count: number
  value: Buffer
}

/**
 * Read exact raw strips using positional I/O. Opening a fresh libvips pipeline
 * for every late strip can decode/read all preceding rows; a TIFF directory
 * already supplies the offsets needed to avoid that quadratic I/O pattern.
 * No color conversion, alpha arithmetic or sample rounding happens here.
 */
export async function openFineArtTiff(
  path: string,
  expected: Partial<FineArtTiffInfo> = {},
): Promise<FineArtTiffReader> {
  if (endianness() !== 'LE')
    throw new Error('Fine Art TIFF interchange requires a little-endian host')
  const file = await open(path, 'r')
  let closed = false
  let bytesRead = 0
  let directoryBytes = 0
  const directoryRanges: Array<[number, number]> = []
  const close = async () => {
    if (!closed) {
      closed = true
      await file.close()
    }
  }
  try {
    const fileInfo = await file.stat()
    if (!fileInfo.isFile() || fileInfo.size < 14 || fileInfo.size >= 0x1_0000_0000)
      throw new Error('Invalid classic TIFF interchange file size')
    const fileSize = fileInfo.size
    const readInto = async (buffer: Buffer, offset: number, length: number, position: number) => {
      if (closed)
        throw new Error('TIFF interchange reader is closed')
      if (!Number.isSafeInteger(position) || position < 0 || position + length > fileSize)
        throw new Error('TIFF byte range is outside the interchange file')
      let done = 0
      while (done < length) {
        const result = await file.read(buffer, offset + done, length - done, position + done)
        if (!result.bytesRead)
          throw new Error('Truncated TIFF interchange pixel or directory data')
        bytesRead += result.bytesRead
        done += result.bytesRead
      }
    }
    const readDirectory = async (length: number, position: number) => {
      directoryBytes += length
      if (!Number.isSafeInteger(length) || length < 0 || directoryBytes > MAX_DIRECTORY_BYTES)
        throw new Error('TIFF interchange directory exceeds its byte budget')
      const data = Buffer.alloc(length)
      await readInto(data, 0, length, position)
      directoryRanges.push([position, position + length])
      return data
    }
    const header = await readDirectory(8, 0)
    if (header.toString('ascii', 0, 2) !== 'II' || header.readUInt16LE(2) !== 42)
      throw new Error('Fine Art requires little-endian classic TIFF interchange')
    const ifdOffset = header.readUInt32LE(4)
    if (ifdOffset < 8)
      throw new Error('Invalid TIFF interchange directory offset')
    const countData = await readDirectory(2, ifdOffset)
    const entryCount = countData.readUInt16LE(0)
    if (!entryCount || entryCount > MAX_DIRECTORY_ENTRIES)
      throw new Error('Invalid TIFF interchange directory entry count')
    const directory = await readDirectory(entryCount * 12 + 4, ifdOffset + 2)
    if (directory.readUInt32LE(entryCount * 12) !== 0)
      throw new Error('TIFF interchange must contain exactly one image')
    const entries = new Map<number, DirectoryEntry>()
    for (let i = 0; i < entryCount; i++) {
      const offset = i * 12
      const id = directory.readUInt16LE(offset)
      if (entries.has(id))
        throw new Error('Duplicate TIFF interchange directory tag')
      entries.set(id, {
        type: directory.readUInt16LE(offset + 2),
        count: directory.readUInt32LE(offset + 4),
        value: directory.subarray(offset + 8, offset + 12),
      })
    }
    if ([322, 323, 324, 325].some(id => entries.has(id)))
      throw new Error('TIFF interchange reader requires strips, not tiles')
    const integers = async (id: number, maxCount: number, fallback?: number[]): Promise<number[]> => {
      const entry = entries.get(id)
      if (!entry) {
        if (fallback)
          return fallback
        throw new Error(`Missing TIFF interchange tag ${id}`)
      }
      if (![3, 4].includes(entry.type) || !entry.count || entry.count > maxCount)
        throw new Error(`Invalid TIFF interchange tag ${id}`)
      const size = entry.type === 3 ? 2 : 4
      const length = entry.count * size
      const data = length <= 4 ? entry.value : await readDirectory(length, entry.value.readUInt32LE(0))
      return Array.from({ length: entry.count }, (_, i) => size === 2 ? data.readUInt16LE(i * size) : data.readUInt32LE(i * size))
    }
    const scalar = async (id: number, fallback?: number) => (await integers(id, 1, fallback === undefined ? undefined : [fallback]))[0]!
    const width = await scalar(256)
    const height = await scalar(257)
    const channels = await scalar(277)
    if (width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE || ![3, 4].includes(channels))
      throw new Error('Unsupported TIFF interchange dimensions or channels')
    if (await scalar(259, 1) !== 1 || await scalar(262) !== 2 || await scalar(284, 1) !== 1 || await scalar(317, 1) !== 1 || await scalar(274, 1) !== 1)
      throw new Error('TIFF interchange must be uncompressed, interleaved, oriented RGB without prediction')
    const bits = await integers(258, channels)
    const formats = await integers(339, channels, [1])
    if (![1, channels].includes(bits.length) || ![1, channels].includes(formats.length) || bits.some(value => value !== bits[0]) || formats.some(value => value !== formats[0]))
      throw new Error('TIFF interchange requires uniform channel sample types')
    const depth = bits[0] === 16 && formats[0] === 1 ? 'ushort' : bits[0] === 32 && formats[0] === 3 ? 'float' : null
    if (!depth)
      throw new Error('TIFF interchange requires RGB16 or float32 samples')
    const extras = await integers(338, 1, [])
    if ((channels === 4 && (extras.length !== 1 || extras[0] !== 2)) || (channels === 3 && extras.length))
      throw new Error('TIFF interchange requires explicit unassociated alpha for RGBA')
    const rowsPerStrip = await scalar(278)
    if (!rowsPerStrip)
      throw new Error('Invalid TIFF interchange rows per strip')
    const stripCount = Math.ceil(height / rowsPerStrip)
    const offsets = await integers(273, stripCount)
    const counts = await integers(279, stripCount)
    if (offsets.length !== stripCount || counts.length !== stripCount)
      throw new Error('TIFF interchange strip count does not match its dimensions')
    const sampleBytes = depth === 'float' ? 4 : 2
    const pixelBytes = channels * sampleBytes
    const rowBytes = width * pixelBytes
    if (!Number.isSafeInteger(rowBytes * height) || rowBytes * height >= 0x1_0000_0000)
      throw new Error('TIFF interchange pixel payload exceeds the classic TIFF budget')
    const ranges: Array<[number, number]> = []
    for (let i = 0; i < stripCount; i++) {
      const needed = Math.min(rowsPerStrip, height - i * rowsPerStrip) * rowBytes
      const start = offsets[i]!
      const end = start + counts[i]!
      if (counts[i] !== needed || start < 8 || end > fileSize)
        throw new Error('TIFF interchange strip byte count or offset is invalid')
      if (directoryRanges.some(([directoryStart, directoryEnd]) => start < directoryEnd && end > directoryStart))
        throw new Error('TIFF interchange strips overlap directory data')
      ranges.push([start, end])
    }
    ranges.sort((a, b) => a[0] - b[0])
    if (ranges.some((range, i) => i > 0 && range[0] < ranges[i - 1]![1]))
      throw new Error('TIFF interchange strips overlap')
    const info: FineArtTiffInfo = { width, height, channels: channels as 3 | 4, depth }
    for (const key of ['width', 'height', 'channels', 'depth'] as const) {
      if (expected[key] !== undefined && expected[key] !== info[key])
        throw new Error(`TIFF interchange ${key} does not match the expected raster`)
    }
    const positionOf = (row: number, left = 0) => offsets[Math.floor(row / rowsPerStrip)]! + (row % rowsPerStrip) * rowBytes + left * pixelBytes
    return {
      ...info,
      get bytesRead() { return bytesRead },
      close,
      async readRegion({ left, top, width: regionWidth, height: regionHeight }) {
        if (closed)
          throw new Error('TIFF interchange reader is closed')
        if (![left, top, regionWidth, regionHeight].every(Number.isSafeInteger) || left < 0 || top < 0 || regionWidth < 1 || regionHeight < 1 || left + regionWidth > width || top + regionHeight > height)
          throw new Error('Invalid TIFF interchange region')
        const regionRowBytes = regionWidth * pixelBytes
        const length = regionRowBytes * regionHeight
        if (length > FINE_ART_TIFF_REGION_BYTES)
          throw new Error('TIFF interchange region exceeds the 16 MiB read budget')
        const output = Buffer.allocUnsafe(length)
        let row = top
        while (row < top + regionHeight) {
          const position = positionOf(row, left)
          let rows = 1
          // Full-width rows may share one read even across contiguous strips.
          // Noncontiguous strips remain separate positional reads.
          if (left === 0 && regionWidth === width) {
            while (row + rows < top + regionHeight && positionOf(row + rows) === position + rows * rowBytes)
              rows++
          }
          await readInto(output, (row - top) * regionRowBytes, rows * regionRowBytes, position)
          row += rows
        }
        return output
      },
    }
  }
  catch (error) {
    await close()
    throw error
  }
}
