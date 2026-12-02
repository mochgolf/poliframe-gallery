import type { FineArtDocument } from '../../shared/fine-art'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  statfs,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { endianness, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import sharp from 'sharp'
import { openFineArtTiff } from './fine-art-tiff'

/** Keep these independent of the legacy compositor's smaller limits. */
export const FINE_ART_INPUT_PIXELS = 160_000_000
export const FINE_ART_OUTPUT_PIXELS = 100_000_000
export const FINE_ART_INPUT_BYTES = 2 * 1024 ** 3
export const FINE_ART_MAX_SIDE = 65_535
export const FINE_ART_PREVIEW_EDGE = 1600
export const FINE_ART_COLOR_VERSION = 'lcms-xyz-float-v2'
export const FINE_ART_STRIP_PIXELS = 65_536

type ColorSettings = FineArtDocument['color']
type OutputProfile = FineArtDocument['output']['profile']
type PixelArray = Uint8Array | Uint16Array | Float32Array

interface Lcms {
  cmsOpenProfileFromMem: (data: Uint8Array, size: number) => number
  cmsCloseProfile: (profile: number) => void
  cmsCreateXYZProfile: () => number
  cmsGetColorSpaceASCII: (profile: number) => string | null
  cmsFormatterForColorspaceOfProfile: (
    profile: number,
    bytes: number,
    float: boolean,
  ) => number
  cmsCreateTransform: (
    input: number,
    inputFormat: number,
    output: number,
    outputFormat: number,
    intent: number,
    flags: number,
  ) => number
  cmsDeleteTransform: (transform: number) => void
  cmsDoTransform: (
    transform: number,
    data: PixelArray,
    pixels: number,
  ) => PixelArray
}

interface LcmsPackage {
  instantiate: (options: { wasmBinary: Uint8Array }) => Promise<Lcms>
  LCMS_VERSION: number
}

export interface FineArtSourceInfo {
  width: number
  height: number
  depth: 'uchar' | 'ushort'
  channels: 3 | 4
  tagged: boolean
  profileSha256: string | null
  sourceSha256: string
  sourceBytes: number
  format: string
}

export interface InspectedSource extends FineArtSourceInfo {
  icc: Buffer | null
}

export interface FineArtColorEvidence {
  strategy: typeof FINE_ART_COLOR_VERSION
  workingSpace: 'linear-sRGB-float32-unbounded'
  connectionSpace: 'CIE-XYZ-D50-float32'
  inputProfile: 'embedded' | 'explicit-assumed-srgb'
  effectiveInputIccSha256: string
  outputProfile: OutputProfile
  outputIccSha256: string
  intent: ColorSettings['intent']
  blackPointCompensation: boolean
  lcmsFlags: number
  lcmsWasmPackage: 'lcms-wasm@1.0.5'
  lcmsDeclaredVersion: number
  wasmSha256: string
}

export function sha256(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export async function hashFineArtFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}

/** Deterministic JSON is also used for the document and manifest identities. */
export function stableFineArtJson(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map(item => stableFineArtJson(item)).join(',')}]`
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return `{${Object.keys(object)
      .sort()
      .filter(key => object[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${stableFineArtJson(object[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

let cmsPromise:
  | Promise<{ cms: Lcms, declaredVersion: number, wasmSha256: string }>
  | undefined
async function getCms() {
  cmsPromise ??= (async () => {
    // The package is ESM and has no TypeScript declarations. Supplying the WASM
    // bytes also avoids fetch(), CDN access, and URL resolution in packaged apps.
    const packageName = 'lcms-wasm'
    const module = (await import(packageName)) as LcmsPackage
    const requireFromHere = createRequire(join(__dirname, 'fine-art-color.js'))
    const wasm = await readFile(
      requireFromHere.resolve('lcms-wasm/dist/lcms.wasm'),
    )
    return {
      cms: await module.instantiate({ wasmBinary: wasm }),
      declaredVersion: module.LCMS_VERSION,
      wasmSha256: sha256(wasm),
    }
  })()
  return cmsPromise
}

let profilesPromise: Promise<Record<OutputProfile, Buffer>> | undefined
export async function fineArtProfiles(): Promise<
  Record<OutputProfile, Buffer>
> {
  profilesPromise ??= (async () => {
    const profiles = {} as Record<OutputProfile, Buffer>
    for (const name of ['srgb', 'p3'] as const) {
      // Use the ICC shipped in the pinned libvips build, then retain its exact
      // bytes. No photograph is passed through Sharp's implicit colour path.
      const image = await sharp({
        create: { width: 1, height: 1, channels: 3, background: '#ffffff' },
      })
        .withIccProfile(name)
        .png()
        .toBuffer()
      const icc = (await sharp(image).metadata()).icc
      if (!icc)
        throw new Error(`Bundled ${name} ICC profile is unavailable`)
      profiles[name] = icc
    }
    return profiles
  })()
  return profilesPromise
}

/** Validate the container before it reaches lcms' ICC parser. */
function checkIccHeader(icc: Buffer) {
  if (
    icc.length < 132
    || icc.length > 8 * 1024 ** 2
    || icc.toString('ascii', 36, 40) !== 'acsp'
    || icc.readUInt32BE(0) > icc.length
    || icc.readUInt32BE(0) < 132
  ) {
    throw new Error('Invalid embedded ICC profile')
  }
  if (icc.toString('ascii', 16, 20) !== 'RGB ') {
    throw new Error(
      'Fine Art v1 requires an RGB ICC profile; CMYK, gray and device-link inputs are not supported',
    )
  }
  if (!['scnr', 'mntr', 'prtr', 'spac'].includes(icc.toString('ascii', 12, 16)))
    throw new Error('Unsupported ICC profile class')
}

async function inspectSource(path: string): Promise<InspectedSource> {
  const before = await stat(path)
  if (!before.isFile() || before.size > FINE_ART_INPUT_BYTES) {
    throw new Error(
      'Fine Art input must be a regular image file of at most 2 GiB',
    )
  }
  const metadata = await sharp(path, {
    ignoreIcc: true,
    limitInputPixels: FINE_ART_INPUT_PIXELS,
    failOn: 'error',
  }).metadata()
  if ((metadata.pages ?? 1) > 1) {
    throw new Error(
      'Fine Art v1 accepts a single image, not a multi-page or animated file',
    )
  }
  if (!['jpeg', 'png', 'tiff', 'webp'].includes(metadata.format))
    throw new Error('Fine Art v1 accepts JPEG, PNG, TIFF or WebP input')
  if (
    !['rgb', 'srgb', 'rgb16'].includes(metadata.space)
    || ![3, 4].includes(metadata.channels)
    || !['uchar', 'ushort'].includes(metadata.depth)
  ) {
    throw new Error('Fine Art v1 requires 8-bit or 16-bit RGB/RGBA pixels')
  }
  const { width, height } = metadata.autoOrient
  if (width > FINE_ART_MAX_SIDE || height > FINE_ART_MAX_SIDE)
    throw new Error('Fine Art input sides must not exceed 65535 pixels')
  if (
    !Number.isSafeInteger(width * height)
    || width * height > FINE_ART_INPUT_PIXELS
  ) {
    throw new Error('Fine Art input exceeds the 160 megapixel budget')
  }
  const icc = metadata.icc ?? null
  if (icc) {
    checkIccHeader(icc)
    const { cms } = await getCms()
    const profile = cms.cmsOpenProfileFromMem(icc, icc.length)
    if (!profile)
      throw new Error('LittleCMS could not open the embedded ICC profile')
    try {
      if (cms.cmsGetColorSpaceASCII(profile) !== 'RGB')
        throw new Error('Fine Art v1 requires an RGB ICC profile')
    }
    finally {
      cms.cmsCloseProfile(profile)
    }
  }
  const sourceSha256 = await hashFineArtFile(path)
  const after = await stat(path)
  if (
    before.size !== after.size
    || before.mtimeMs !== after.mtimeMs
    || before.ctimeMs !== after.ctimeMs
  ) {
    throw new Error('Source image changed while it was being inspected')
  }
  return {
    width,
    height,
    depth: metadata.depth as 'uchar' | 'ushort',
    channels: metadata.channels as 3 | 4,
    tagged: !!icc,
    profileSha256: icc ? sha256(icc) : null,
    sourceSha256,
    sourceBytes: before.size,
    format: metadata.format,
    icc,
  }
}

// Interactive work may reuse a verified content identity while the file's
// nanosecond identity is unchanged. Exports always hash and inspect afresh.
// This cache is deliberately process-local; a restart verifies the bytes again.
const inspectedPreviews = new Map<string, { stamp: string, value: InspectedSource }>()
async function sourceStamp(path: string) {
  const value = await stat(path, { bigint: true })
  if (!value.isFile())
    throw new Error('Fine Art input must be a regular file')
  return `${value.dev}:${value.ino}:${value.size}:${value.mtimeNs}:${value.ctimeNs}`
}

export async function inspectFineArtPreviewSource(path: string): Promise<InspectedSource> {
  const before = await sourceStamp(path)
  const previous = inspectedPreviews.get(path)
  if (previous?.stamp === before) {
    inspectedPreviews.delete(path)
    inspectedPreviews.set(path, previous)
    return previous.value
  }
  const value = await inspectSource(path)
  if (before !== await sourceStamp(path))
    throw new Error('Source image changed while preparing its preview')
  inspectedPreviews.delete(path)
  inspectedPreviews.set(path, { stamp: before, value })
  while (inspectedPreviews.size > 16)
    inspectedPreviews.delete(inspectedPreviews.keys().next().value!)
  return value
}

export async function inspectFineArtSource(
  path: string,
): Promise<FineArtSourceInfo> {
  const { icc: _icc, ...info } = await inspectSource(path)
  return info
}

type Matrix = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
]

function invert3(m: Matrix): Matrix {
  const [a, b, c, d, e, f, g, h, i] = m
  const determinant
    = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12)
    throw new Error('Invalid working RGB matrix')
  return [
    e * i - f * h,
    c * h - b * i,
    b * f - c * e,
    f * g - d * i,
    a * i - c * g,
    c * d - a * f,
    d * h - e * g,
    b * g - a * h,
    a * e - b * d,
  ].map(value => value / determinant) as unknown as Matrix
}

/**
 * Use the actual bundled ICC's D50-adapted primaries, avoiding a second,
 * slightly different hard-coded chromatic adaptation matrix. No TRC is used:
 * our working values are explicitly linear and may be negative or above one.
 */
function linearRgbToXyzMatrix(icc: Buffer): Matrix {
  const count = icc.readUInt32BE(128)
  if (132 + count * 12 > icc.length)
    throw new Error('Invalid ICC tag table')
  const xyz: Record<string, number[]> = {}
  for (let i = 0; i < count; i++) {
    const entry = 132 + i * 12
    const name = icc.toString('ascii', entry, entry + 4)
    if (!['rXYZ', 'gXYZ', 'bXYZ'].includes(name))
      continue
    const offset = icc.readUInt32BE(entry + 4)
    if (
      offset + 20 > icc.length
      || icc.toString('ascii', offset, offset + 4) !== 'XYZ '
    ) {
      throw new Error('Invalid ICC RGB colourant tag')
    }
    xyz[name] = [8, 12, 16].map(
      delta => icc.readInt32BE(offset + delta) / 65536,
    )
  }
  if (!xyz.rXYZ || !xyz.gXYZ || !xyz.bXYZ)
    throw new Error('Bundled sRGB profile has no matrix colourants')
  return [
    xyz.rXYZ[0]!,
    xyz.gXYZ[0]!,
    xyz.bXYZ[0]!,
    xyz.rXYZ[1]!,
    xyz.gXYZ[1]!,
    xyz.bXYZ[1]!,
    xyz.rXYZ[2]!,
    xyz.gXYZ[2]!,
    xyz.bXYZ[2]!,
  ]
}

function applyMatrix(
  m: Matrix,
  x: number,
  y: number,
  z: number,
): [number, number, number] {
  return [
    m[0] * x + m[1] * y + m[2] * z,
    m[3] * x + m[4] * y + m[5] * z,
    m[6] * x + m[7] * y + m[8] * z,
  ]
}

export interface FineArtColorSession {
  evidence: FineArtColorEvidence
  outputIcc: Buffer
  /** Unassociated encoded RGB16(A) -> unassociated linear RGB float32(A). */
  toWorking: (pixels: Uint16Array, channels: 3 | 4) => Float32Array
  /** Linear RGB(A) -> encoded RGB16. Alpha must already have been flattened. */
  fromWorking: (pixels: Float32Array, channels?: 3 | 4) => Uint16Array
  color: (hex: string) => [number, number, number]
  close: () => void
}

export async function createFineArtColorSession(
  inputIcc: Buffer | null,
  settings: ColorSettings,
  output: OutputProfile,
): Promise<FineArtColorSession> {
  if (!inputIcc && settings.untaggedPolicy !== 'assume-srgb') {
    throw new Error(
      'The image has no embedded ICC profile. Choose “Assume sRGB” explicitly before rendering',
    )
  }
  if (
    !['relative-colorimetric', 'perceptual'].includes(settings.intent)
    || typeof settings.blackPointCompensation !== 'boolean'
  ) {
    throw new Error('Invalid Fine Art colour policy')
  }
  const profiles = await fineArtProfiles()
  const effectiveInput = inputIcc ?? profiles.srgb
  checkIccHeader(effectiveInput)
  const { cms, declaredVersion, wasmSha256 } = await getCms()
  const handles: number[] = []
  const transforms: number[] = []
  const profile = (bytes: Buffer) => {
    const handle = cms.cmsOpenProfileFromMem(bytes, bytes.length)
    if (!handle)
      throw new Error('LittleCMS rejected an ICC profile')
    handles.push(handle)
    return handle
  }
  const close = () => {
    for (const transform of transforms.splice(0))
      cms.cmsDeleteTransform(transform)
    for (const handle of handles.splice(0)) cms.cmsCloseProfile(handle)
  }
  try {
    const input = profile(effectiveInput)
    const destination = profile(profiles[output])
    const srgb = profile(profiles.srgb)
    const xyz = cms.cmsCreateXYZProfile()
    if (!xyz)
      throw new Error('LittleCMS could not create the XYZ connection profile')
    handles.push(xyz)
    const intent = settings.intent === 'relative-colorimetric' ? 1 : 0
    // These are real LCMS flags, not unsupported Sharp options. NOOPTIMIZE
    // avoids silently substituting a low-resolution precomputed transform.
    const flags = 0x0100 | (settings.blackPointCompensation ? 0x2000 : 0)
    const format = (handle: number, bytes: number, float = false) =>
      cms.cmsFormatterForColorspaceOfProfile(handle, bytes, float)
    const makeTransform = (
      from: number,
      fromFormat: number,
      to: number,
      toFormat: number,
    ) => {
      const handle = cms.cmsCreateTransform(
        from,
        fromFormat,
        to,
        toFormat,
        intent,
        flags,
      )
      if (!handle) {
        throw new Error(
          'LittleCMS could not construct the requested ICC transform',
        )
      }
      transforms.push(handle)
      return handle
    }
    const decode = makeTransform(
      input,
      format(input, 2),
      xyz,
      format(xyz, 4, true),
    )
    const encode = makeTransform(
      xyz,
      format(xyz, 4, true),
      destination,
      format(destination, 2),
    )
    const uiDecode = makeTransform(
      srgb,
      format(srgb, 1),
      xyz,
      format(xyz, 4, true),
    )
    const toXyz = linearRgbToXyzMatrix(profiles.srgb)
    const fromXyz = invert3(toXyz)
    const colorCache = new Map<string, [number, number, number]>()
    const evidence: FineArtColorEvidence = {
      strategy: FINE_ART_COLOR_VERSION,
      workingSpace: 'linear-sRGB-float32-unbounded',
      connectionSpace: 'CIE-XYZ-D50-float32',
      inputProfile: inputIcc ? 'embedded' : 'explicit-assumed-srgb',
      effectiveInputIccSha256: sha256(effectiveInput),
      outputProfile: output,
      outputIccSha256: sha256(profiles[output]),
      intent: settings.intent,
      blackPointCompensation: settings.blackPointCompensation,
      lcmsFlags: flags,
      lcmsWasmPackage: 'lcms-wasm@1.0.5',
      lcmsDeclaredVersion: declaredVersion,
      wasmSha256,
    }
    return {
      evidence,
      outputIcc: profiles[output],
      close,
      toWorking(pixels, channels) {
        const count = pixels.length / channels
        if (!Number.isInteger(count) || count > FINE_ART_STRIP_PIXELS)
          throw new Error('Colour conversion chunk exceeds its pixel budget')
        const rgb = channels === 3 ? pixels : new Uint16Array(count * 3)
        if (channels === 4) {
          for (let i = 0; i < count; i++)
            rgb.set(pixels.subarray(i * 4, i * 4 + 3), i * 3)
        }
        const xyzPixels = cms.cmsDoTransform(
          decode,
          rgb,
          count,
        ) as Float32Array
        const working = new Float32Array(count * channels)
        for (let i = 0; i < count; i++) {
          const p = i * 3
          const values = applyMatrix(
            fromXyz,
            xyzPixels[p]!,
            xyzPixels[p + 1]!,
            xyzPixels[p + 2]!,
          )
          working.set(values, i * channels)
          if (channels === 4)
            working[i * 4 + 3] = pixels[i * 4 + 3]! / 65535
        }
        return working
      },
      fromWorking(pixels, channels = 3) {
        const count = pixels.length / channels
        if (!Number.isInteger(count) || count > FINE_ART_STRIP_PIXELS)
          throw new Error('Colour conversion chunk exceeds its pixel budget')
        const xyzPixels = new Float32Array(count * 3)
        for (let i = 0; i < count; i++) {
          const p = i * channels
          if (channels === 4 && Math.abs(pixels[p + 3]! - 1) > 1e-5) {
            throw new Error(
              'The final Fine Art image must be opaque before colour encoding',
            )
          }
          const values = applyMatrix(
            toXyz,
            pixels[p]!,
            pixels[p + 1]!,
            pixels[p + 2]!,
          )
          if (!values.every(Number.isFinite))
            throw new Error('Non-finite colour sample in the render')
          xyzPixels.set(values, i * 3)
        }
        return cms.cmsDoTransform(encode, xyzPixels, count) as Uint16Array
      },
      color(hex) {
        if (!/^#[\da-f]{6}$/i.test(hex)) {
          throw new Error(
            'Material and text colours must be six-digit sRGB hex values',
          )
        }
        let value = colorCache.get(hex)
        if (!value) {
          const rgb = Uint8Array.from(
            [1, 3, 5].map(offset =>
              Number.parseInt(hex.slice(offset, offset + 2), 16),
            ),
          )
          const xyzPixel = cms.cmsDoTransform(uiDecode, rgb, 1) as Float32Array
          value = applyMatrix(
            fromXyz,
            xyzPixel[0]!,
            xyzPixel[1]!,
            xyzPixel[2]!,
          )
          colorCache.set(hex, value)
        }
        return value
      },
    }
  }
  catch (error) {
    close()
    throw error
  }
}

/**
 * Small, uncompressed TIFF interchange writer. Pixel processing remains in
 * libvips/LCMS; this only writes standard TIFF tags and contiguous strip bytes.
 * Multiple strips permit bounded reads instead of one multi-gigabyte strip.
 */
export async function createFineArtTiffWriter(
  path: string,
  options: {
    width: number
    height: number
    channels: 3 | 4
    depth: 'float' | 'ushort'
    icc?: Buffer
    dpi?: number
  },
) {
  if (endianness() !== 'LE')
    throw new Error('This Fine Art build requires a little-endian host')
  const { width, height, channels, depth, icc, dpi = 300 } = options
  const bytesPerSample = depth === 'float' ? 4 : 2
  if (
    ![width, height].every(
      value => Number.isSafeInteger(value) && value > 0,
    )
    || ![3, 4].includes(channels)
  ) {
    throw new Error('Invalid TIFF interchange dimensions')
  }
  const rows = Math.max(
    1,
    Math.min(128, Math.floor(FINE_ART_STRIP_PIXELS / width)),
  )
  const strips = Math.ceil(height / rows)
  const pixelBytes = width * height * channels * bytesPerSample
  const tags: Array<{ id: number, type: number, count: number, data: Buffer }>
    = []
  const shorts = (...values: number[]) => {
    const data = Buffer.alloc(values.length * 2)
    values.forEach((value, i) => data.writeUInt16LE(value, i * 2))
    return data
  }
  const longs = (...values: number[]) => {
    const data = Buffer.alloc(values.length * 4)
    values.forEach((value, i) => data.writeUInt32LE(value, i * 4))
    return data
  }
  const tag = (id: number, type: number, count: number, data: Buffer) =>
    tags.push({ id, type, count, data })
  tag(256, 4, 1, longs(width))
  tag(257, 4, 1, longs(height))
  tag(
    258,
    3,
    channels,
    shorts(
      ...Array.from<number>({ length: channels }).fill(bytesPerSample * 8),
    ),
  )
  tag(259, 3, 1, shorts(1))
  tag(262, 3, 1, shorts(2))
  const offsets = Buffer.alloc(strips * 4)
  tag(273, 4, strips, offsets)
  tag(277, 3, 1, shorts(channels))
  tag(278, 4, 1, longs(rows))
  const counts = Array.from(
    { length: strips },
    (_, strip) =>
      Math.min(rows, height - strip * rows) * width * channels * bytesPerSample,
  )
  tag(279, 4, strips, longs(...counts))
  tag(282, 5, 1, longs(Math.round(dpi * 1000), 1000))
  tag(283, 5, 1, longs(Math.round(dpi * 1000), 1000))
  tag(284, 3, 1, shorts(1))
  tag(296, 3, 1, shorts(2))
  if (channels === 4)
    tag(338, 3, 1, shorts(2))
  tag(
    339,
    3,
    channels,
    shorts(
      ...Array.from<number>({ length: channels }).fill(
        depth === 'float' ? 3 : 1,
      ),
    ),
  )
  if (icc)
    tag(34675, 7, icc.length, icc)
  tags.sort((a, b) => a.id - b.id)
  let headSize = 8 + 2 + tags.length * 12 + 4
  for (const entry of tags) {
    if (entry.data.length > 4)
      headSize += (entry.data.length + 3) & ~3
  }
  if (headSize + pixelBytes >= 0xFFFFFFFF)
    throw new Error('TIFF interchange file exceeds the classic TIFF limit')
  let pixelOffset = headSize
  counts.forEach((count, i) => {
    offsets.writeUInt32LE(pixelOffset, i * 4)
    pixelOffset += count
  })
  const header = Buffer.alloc(headSize)
  header.write('II')
  header.writeUInt16LE(42, 2)
  header.writeUInt32LE(8, 4)
  header.writeUInt16LE(tags.length, 8)
  let dataOffset = 8 + 2 + tags.length * 12 + 4
  tags.forEach((entry, i) => {
    const offset = 10 + i * 12
    header.writeUInt16LE(entry.id, offset)
    header.writeUInt16LE(entry.type, offset + 2)
    header.writeUInt32LE(entry.count, offset + 4)
    if (entry.data.length <= 4) {
      entry.data.copy(header, offset + 8)
    }
    else {
      header.writeUInt32LE(dataOffset, offset + 8)
      entry.data.copy(header, dataOffset)
      dataOffset += (entry.data.length + 3) & ~3
    }
  })
  const file = await open(path, 'wx')
  try {
    await file.writeFile(header)
  }
  catch (error) {
    await file.close().catch(() => {})
    throw error
  }
  let written = 0
  let closed = false
  return {
    async write(data: Buffer | Uint8Array) {
      if (closed || written + data.byteLength > pixelBytes)
        throw new Error('Invalid TIFF pixel payload length')
      let offset = 0
      while (offset < data.byteLength) {
        const result = await file.write(data, offset, data.byteLength - offset)
        if (!result.bytesWritten)
          throw new Error('Incomplete TIFF pixel write')
        offset += result.bytesWritten
      }
      written += data.byteLength
    },
    async close(complete = true) {
      if (!closed) {
        closed = true
        await file.close()
      }
      if (complete && written !== pixelBytes)
        throw new Error('Incomplete TIFF pixel payload')
    },
  }
}

function view16(buffer: Buffer): Uint16Array {
  return new Uint16Array(
    buffer.buffer,
    buffer.byteOffset,
    buffer.byteLength / 2,
  )
}

export function viewFloat(buffer: Buffer): Float32Array {
  return new Float32Array(
    buffer.buffer,
    buffer.byteOffset,
    buffer.byteLength / 4,
  )
}

export function pixelBytes(array: Uint16Array | Float32Array): Buffer {
  return Buffer.from(array.buffer, array.byteOffset, array.byteLength)
}

export function fineArtNative(input: string | Buffer) {
  return sharp(input, {
    ignoreIcc: true,
    limitInputPixels: FINE_ART_INPUT_PIXELS,
    failOn: 'error',
  })
    .pipelineColourspace('scrgb')
    .toColourspace('scrgb')
}

/**
 * A conservative upper estimate is supplied by the caller. Reserve 10% plus
 * 128 MiB for TIFF headers, encoder overhead and small verification files.
 */
export async function ensureFineArtDiskSpace(
  directory: string,
  estimatedPixelBytes: number,
): Promise<void> {
  if (!Number.isFinite(estimatedPixelBytes) || estimatedPixelBytes < 0)
    throw new Error('Invalid Fine Art temporary storage estimate')
  const stats = await statfs(directory, { bigint: true })
  const available = stats.bavail * stats.bsize
  const required = BigInt(
    Math.ceil(estimatedPixelBytes * 1.1 + 128 * 1024 ** 2),
  )
  if (available < required) {
    throw new Error(
      `Insufficient temporary disk space: about ${(Number(required) / 1024 ** 3).toFixed(2)} GiB required, ${(Number(available) / 1024 ** 3).toFixed(2)} GiB available. Choose a disk-backed scratch folder with more free space`,
    )
  }
}

export async function prepareFineArtSource(
  path: string,
  settings: ColorSettings,
  output: OutputProfile,
  workspace: string,
  previewInspected?: InspectedSource,
) {
  const inspected = previewInspected ?? await inspectSource(path)
  const { icc, ...source } = inspected
  await ensureFineArtDiskSpace(
    workspace,
    source.width * source.height * (source.channels * 2 + 16),
  )
  const session = await createFineArtColorSession(icc, settings, output)
  const encodedPath = join(workspace, 'source-encoded16.tiff')
  const linearPath = join(workspace, 'source-linear32.tiff')
  try {
    // ignoreIcc + no resize: decode/orient and expand 8-bit samples to 16-bit,
    // never convert the profile here. File output avoids raw().toBuffer()'s
    // mandatory whole-image allocation in Sharp 0.35.5.
    await sharp(path, {
      ignoreIcc: true,
      limitInputPixels: FINE_ART_INPUT_PIXELS,
      failOn: 'error',
    })
      .autoOrient()
      .pipelineColourspace('rgb16')
      .toColourspace('rgb16')
      .tiff({ compression: 'none' })
      .toFile(encodedPath)
    const reader = await openFineArtTiff(encodedPath, { ...source, depth: 'ushort' })
    const rows = Math.max(1, Math.floor(FINE_ART_STRIP_PIXELS / source.width))
    let writer: Awaited<ReturnType<typeof createFineArtTiffWriter>> | undefined
    try {
      writer = await createFineArtTiffWriter(linearPath, {
        ...source,
        channels: 4,
        depth: 'float',
      })
      for (let top = 0; top < source.height; top += rows) {
        const height = Math.min(rows, source.height - top)
        const data = await reader.readRegion({ left: 0, top, width: source.width, height })
        // A very wide single row may exceed the LCMS block; divide it again.
        const samples = view16(data)
        for (
          let start = 0;
          start < samples.length;
          start += FINE_ART_STRIP_PIXELS * source.channels
        ) {
          const working = session.toWorking(
            samples.subarray(
              start,
              start + FINE_ART_STRIP_PIXELS * source.channels,
            ),
            source.channels,
          )
          // Sharp 0.35.5 ApplyAlpha uses 255 when rotate() adds alpha to an
          // RGB scRGB image. Supplying real float RGBA with alpha=1 beforehand
          // avoids that path, including for originally opaque photographs.
          if (source.channels === 4) {
            await writer.write(pixelBytes(working))
          }
          else {
            const rgba = new Float32Array((working.length / 3) * 4)
            for (
              let sourceOffset = 0, target = 0;
              sourceOffset < working.length;
              sourceOffset += 3, target += 4
            ) {
              rgba[target] = working[sourceOffset]!
              rgba[target + 1] = working[sourceOffset + 1]!
              rgba[target + 2] = working[sourceOffset + 2]!
              rgba[target + 3] = 1
            }
            await writer.write(pixelBytes(rgba))
          }
        }
      }
      await writer.close()
    }
    catch (error) {
      await writer?.close(false)
      throw error
    }
    finally {
      await reader.close()
    }
    await rm(encodedPath, { force: true })
    return { source, session, linearPath }
  }
  catch (error) {
    session.close()
    throw error
  }
}

export async function encodeFineArtPixels(
  linearPath: string,
  encodedPath: string,
  width: number,
  height: number,
  dpi: number,
  session: FineArtColorSession,
  flattenColor?: [number, number, number],
) {
  const reader = await openFineArtTiff(linearPath, { width, height, depth: 'float' })
  const channels = reader.channels
  let writer: Awaited<ReturnType<typeof createFineArtTiffWriter>> | undefined
  const pixelHash = createHash('sha256')
  try {
    writer = await createFineArtTiffWriter(encodedPath, {
      width,
      height,
      channels: 3,
      depth: 'ushort',
      icc: session.outputIcc,
      dpi,
    })
    const rows = Math.max(1, Math.floor(FINE_ART_STRIP_PIXELS / width))
    for (let top = 0; top < height; top += rows) {
      const data = await reader.readRegion({ left: 0, top, width, height: Math.min(rows, height - top) })
      const samples = viewFloat(data)
      for (
        let start = 0;
        start < samples.length;
        start += FINE_ART_STRIP_PIXELS * channels
      ) {
        const chunk = samples.subarray(
          start,
          start + FINE_ART_STRIP_PIXELS * channels,
        )
        let encoded: Uint16Array
        if (flattenColor && channels === 4) {
          const flattened = new Float32Array((chunk.length / 4) * 3)
          for (let i = 0, target = 0; i < chunk.length; i += 4, target += 3) {
            const alpha = Math.max(0, Math.min(1, chunk[i + 3]!))
            for (let channel = 0; channel < 3; channel++) {
              flattened[target + channel]
                = chunk[i + channel]! * alpha
                  + flattenColor[channel]! * (1 - alpha)
            }
          }
          encoded = session.fromWorking(flattened)
        }
        else {
          encoded = session.fromWorking(chunk, channels)
        }
        const bytes = pixelBytes(encoded)
        pixelHash.update(bytes)
        await writer.write(bytes)
      }
    }
    await writer.close()
  }
  catch (error) {
    await writer?.close(false)
    throw error
  }
  finally {
    await reader.close()
  }
  return pixelHash.digest('hex')
}

/** Source thumbnail uses exactly the same explicit input policy and CMS as export. */
export async function renderSourcePreview(
  path: string,
  policy: ColorSettings['untaggedPolicy'],
  maxEdge = FINE_ART_PREVIEW_EDGE,
  scratchDir?: string,
): Promise<Buffer> {
  if (
    !Number.isInteger(maxEdge)
    || maxEdge < 1
    || maxEdge > FINE_ART_PREVIEW_EDGE
  ) {
    throw new Error('Invalid Fine Art source preview size')
  }
  const directory = await createFineArtWorkspace(scratchDir)
  let session: FineArtColorSession | undefined
  try {
    const prepared = await prepareFineArtSource(
      path,
      {
        untaggedPolicy: policy,
        intent: 'relative-colorimetric',
        blackPointCompensation: true,
      },
      'srgb',
      directory,
    )
    session = prepared.session
    const reduced = join(directory, 'preview-linear.tiff')
    const info = await fineArtNative(prepared.linearPath)
      .resize({
        width: maxEdge,
        height: maxEdge,
        fit: 'inside',
        withoutEnlargement: true,
        fastShrinkOnLoad: false,
      })
      .tiff({ compression: 'none' })
      .toFile(reduced)
    await rm(prepared.linearPath, { force: true })
    const encoded = join(directory, 'preview-encoded.tiff')
    await encodeFineArtPixels(
      reduced,
      encoded,
      info.width,
      info.height,
      300,
      session,
      session.color('#ffffff'),
    )
    return await sharp(encoded, { ignoreIcc: true })
      .keepIccProfile()
      .pipelineColourspace('rgb16')
      .toColourspace('srgb')
      .png()
      .toBuffer()
  }
  finally {
    session?.close()
    await rm(directory, { recursive: true, force: true })
  }
}

export async function createFineArtWorkspace(scratchDir?: string) {
  if (scratchDir)
    await mkdir(scratchDir, { recursive: true })
  return mkdtemp(join(scratchDir ?? tmpdir(), 'poliframe-fine-art-'))
}

/** Encode only; ICC assignment comes from the tagged RGB16 interchange file. */
export function encodeFineArtFile(
  encodedPath: string,
  output: Pick<
    FineArtDocument['output'],
    'format' | 'depth' | 'quality' | 'dpi'
  >,
) {
  if (output.format === 'jpeg' && output.depth !== 8) {
    throw new Error(
      'JPEG requires 8-bit output; choose PNG or TIFF for 16-bit',
    )
  }
  if (output.format === 'tiff' && output.depth !== 16)
    throw new Error('Fine Art TIFF output is 16-bit')
  let image = sharp(encodedPath, {
    ignoreIcc: true,
    limitInputPixels: FINE_ART_OUTPUT_PIXELS,
  })
    .keepIccProfile()
    .pipelineColourspace('rgb16')
    .toColourspace(output.depth === 16 ? 'rgb16' : 'srgb')
  if (output.format === 'jpeg') {
    // withMetadata() would silently request a Sharp ICC transform. Set only
    // new resolution EXIF instead; no source EXIF/GPS is copied into the export.
    image = image
      .withExif({
        IFD0: {
          XResolution: `${Math.round(output.dpi * 1000)}/1000`,
          YResolution: `${Math.round(output.dpi * 1000)}/1000`,
          ResolutionUnit: '2',
        },
      })
      .jpeg({ quality: output.quality, chromaSubsampling: '4:4:4' })
  }
  else if (output.format === 'png') {
    image = image.png({ compressionLevel: 6, palette: false })
  }
  else {
    image = image.tiff({
      compression: 'lzw',
      xres: output.dpi / 25.4,
      yres: output.dpi / 25.4,
      resolutionUnit: 'inch',
    })
  }
  return image
}

export async function hashFineArtDecodedPixels(
  path: string,
  scratchDir?: string,
): Promise<string> {
  const metadata = await sharp(path, {
    ignoreIcc: true,
    limitInputPixels: FINE_ART_OUTPUT_PIXELS,
  }).metadata()
  const hash = createHash('sha256')
  const rows = Math.max(1, Math.floor(FINE_ART_STRIP_PIXELS / metadata.width))
  // Decode compressed output once. Reopening a PNG/JPEG for every strip would
  // repeatedly decompress its prefix and turn verification into quadratic work.
  const directory = await mkdtemp(
    join(scratchDir ?? tmpdir(), 'poliframe-fine-art-verify-'),
  )
  const decodedPath = join(directory, 'decoded16.tiff')
  try {
    await sharp(path, {
      ignoreIcc: true,
      limitInputPixels: FINE_ART_OUTPUT_PIXELS,
    })
      .pipelineColourspace('rgb16')
      .removeAlpha()
      .toColourspace('rgb16')
      .tiff({ compression: 'none' })
      .toFile(decodedPath)
    const reader = await openFineArtTiff(decodedPath, {
      width: metadata.width,
      height: metadata.height,
      channels: 3,
      depth: 'ushort',
    })
    try {
      for (let top = 0; top < metadata.height; top += rows) {
        const data = await reader.readRegion({
          left: 0,
          top,
          width: metadata.width,
          height: Math.min(rows, metadata.height - top),
        })
        hash.update(data)
      }
    }
    finally {
      await reader.close()
    }
    return hash.digest('hex')
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function ensureFineArtDestination(destination: string) {
  const parent = await stat(dirname(destination))
  if (!parent.isDirectory())
    throw new Error('The output folder is unavailable')
}
