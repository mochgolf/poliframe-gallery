/**
 * Versioned single-photograph matting document. Physical dimensions are mm.
 * Image transforms are rotate -> flip -> normalized crop in the expanded box.
 * This module has no renderer, DOM, filesystem or native-library dependency.
 */
export const FINE_ART_SCHEMA_VERSION = 1 as const

export interface FineArtSize { width: number, height: number }
export interface FineArtRect extends FineArtSize { x: number, y: number }
export interface FineArtInsets { top: number, right: number, bottom: number, left: number }
export type FineArtAspect = 'original' | 'free' | '135' | '617' | '6x6' | '6x9' | '4x5' | '5x7' | '8x10'
export type FineArtPagePreset = '11x14in' | '16x20in' | '30x40cm' | '40x50cm' | 'custom'
export type FineArtPurpose = 'display' | 'print' | 'plan'
export type FineArtMountStyle = 'window-mat' | 'paper' | 'float'
export type FineArtPaperPreset = 'cotton-matte' | 'baryta' | 'rc'
export type FineArtMatPreset = 'warm-white' | 'cool-white' | 'neutral-white' | 'charcoal'
export type FineArtFrameMaterial = 'black-metal' | 'natural-wood'

export interface FineArtCrop {
  rotation: number
  flipX: boolean
  flipY: boolean
  aspect: FineArtAspect
  orientation: 'landscape' | 'portrait'
  rect: FineArtRect
}

export interface FineArtMetadata {
  title: string
  series: string
  number: string
  photographer: string
  camera: string
  lens: string
  film: string
  format: string
  iso: string
  ei: string
  aperture: string
  shutter: string
  development: string
  date: string
  location: string
  notes: string
}
export type FineArtMetadataField = keyof FineArtMetadata

export interface FineArtDocument {
  schemaVersion: typeof FINE_ART_SCHEMA_VERSION
  revision: number
  crop: FineArtCrop
  /** These are the face dimensions of the paper/backing board, excluding the frame. */
  page: {
    preset: FineArtPagePreset
    widthMm: number
    heightMm: number
    /** Minimum free space around the composition; unused space remains centred. */
    marginsMm: FineArtInsets
  }
  mount: {
    style: FineArtMountStyle
    /** Real paper border around the printed image, independent from page margins. */
    paperBorderMm: FineArtInsets
    /** Mat overlaps the paper, including its white border, by this much per side. */
    overlapMm: number
    /** Minimum air/backing gap around the paper in a float mount. */
    floatGapMm: number
  }
  paper: { preset: FineArtPaperPreset, color: string, texture: number }
  mat: { preset: FineArtMatPreset, color: string, thicknessMm: number, bevelMm: number, texture: number }
  frame: { enabled: boolean, material: FineArtFrameMaterial, widthMm: number, color: string }
  presentation: { background: string, paddingMm: number, shadows: boolean, textures: boolean, seed: number }
  metadata: FineArtMetadata
  caption: {
    enabled: boolean
    fields: FineArtMetadataField[]
    fontFamily: string
    fontSizePt: number
    lineHeight: number
    color: string
    align: 'left' | 'center' | 'right'
    gapMm: number
    /** Reserved caption area; text is never allowed to overlap the photograph. */
    heightMm: number
  }
  color: {
    untaggedPolicy: 'reject' | 'assume-srgb'
    intent: 'relative-colorimetric' | 'perceptual'
    blackPointCompensation: boolean
  }
  output: {
    purpose: FineArtPurpose
    dpi: number
    format: 'jpeg' | 'png' | 'tiff'
    depth: 8 | 16
    profile: 'srgb' | 'p3'
    quality: number
  }
}

export interface FineArtLayout {
  /** All rectangles below are millimetres in output coordinates. */
  widthMm: number
  heightMm: number
  page: FineArtRect
  available: FineArtRect
  paper: FineArtRect
  image: FineArtRect
  window: FineArtRect | null
  frameOuter: FineArtRect | null
  caption: FineArtRect | null
  rotatedSource: FineArtSize
  croppedSource: FineArtSize
  imageDpi: number
  warnings: string[]
}

export const FINE_ART_ASPECT_PRESETS: ReadonlyArray<{ id: FineArtAspect, label: string, ratio: number | null }> = [
  { id: 'original', label: 'Original · retain all edges', ratio: null },
  { id: 'free', label: 'Free', ratio: null },
  { id: '135', label: '135 · 3:2', ratio: 3 / 2 },
  // 6×17 is a format name, not an exact 17/6 image ratio. Linhof specifies 3:1:
  // https://linhof.com/wp-content/uploads/2015/04/Technorama617_e.pdf (THE FORMAT).
  // Keep the original crop for other backs or scans whose actual aperture differs.
  { id: '617', label: '617 · 3:1（近似）', ratio: 3 },
  { id: '6x6', label: '6 × 6', ratio: 1 },
  { id: '6x9', label: '6 × 9', ratio: 3 / 2 },
  { id: '4x5', label: '4 × 5', ratio: 5 / 4 },
  { id: '5x7', label: '5 × 7', ratio: 7 / 5 },
  { id: '8x10', label: '8 × 10', ratio: 5 / 4 },
]

export const FINE_ART_PAGE_PRESETS: ReadonlyArray<{ id: FineArtPagePreset, label: string, widthMm: number, heightMm: number }> = [
  { id: '11x14in', label: '11 × 14 in', widthMm: 279.4, heightMm: 355.6 },
  { id: '16x20in', label: '16 × 20 in', widthMm: 406.4, heightMm: 508 },
  { id: '30x40cm', label: '30 × 40 cm', widthMm: 300, heightMm: 400 },
  { id: '40x50cm', label: '40 × 50 cm', widthMm: 400, heightMm: 500 },
]

export const FINE_ART_PAPER_PRESETS: ReadonlyArray<{ id: FineArtPaperPreset, label: string, color: string, texture: number }> = [
  { id: 'cotton-matte', label: 'Cotton matte', color: '#f6f3eb', texture: 0.35 },
  { id: 'baryta', label: 'Baryta', color: '#f7f5ef', texture: 0.12 },
  { id: 'rc', label: 'RC paper', color: '#f5f5f2', texture: 0.06 },
]

export const FINE_ART_MAT_PRESETS: ReadonlyArray<{ id: FineArtMatPreset, label: string, color: string, texture: number }> = [
  { id: 'warm-white', label: 'Warm white', color: '#f1eee5', texture: 0.28 },
  { id: 'cool-white', label: 'Cool white', color: '#eef0ee', texture: 0.22 },
  { id: 'neutral-white', label: 'Neutral white', color: '#f0efeb', texture: 0.2 },
  { id: 'charcoal', label: 'Charcoal', color: '#343536', texture: 0.16 },
]

export const FINE_ART_FRAME_PRESETS: ReadonlyArray<{ id: FineArtFrameMaterial, label: string, color: string, widthMm: number }> = [
  { id: 'black-metal', label: 'Black metal', color: '#242527', widthMm: 5 },
  { id: 'natural-wood', label: 'Natural wood', color: '#6a5140', widthMm: 10 },
]

export function defaultFineArtDocument(): FineArtDocument {
  return {
    schemaVersion: FINE_ART_SCHEMA_VERSION,
    revision: 0,
    crop: {
      rotation: 0,
      flipX: false,
      flipY: false,
      aspect: 'original',
      orientation: 'landscape',
      rect: { x: 0, y: 0, width: 1, height: 1 },
    },
    page: { preset: '30x40cm', widthMm: 400, heightMm: 300, marginsMm: { top: 28, right: 28, bottom: 38, left: 28 } },
    mount: { style: 'window-mat', paperBorderMm: { top: 6, right: 6, bottom: 6, left: 6 }, overlapMm: 0, floatGapMm: 8 },
    paper: { preset: 'cotton-matte', color: '#f6f3eb', texture: 0.35 },
    mat: { preset: 'warm-white', color: '#f1eee5', thicknessMm: 1.5, bevelMm: 1.2, texture: 0.28 },
    frame: { enabled: true, material: 'black-metal', widthMm: 5, color: '#242527' },
    presentation: { background: '#e7e6e2', paddingMm: 12, shadows: true, textures: true, seed: 2460 },
    metadata: { title: '', series: '', number: '', photographer: '', camera: '', lens: '', film: '', format: '', iso: '', ei: '', aperture: '', shutter: '', development: '', date: '', location: '', notes: '' },
    caption: { enabled: false, fields: ['title', 'film', 'format'], fontFamily: 'Geist Mono', fontSizePt: 9, lineHeight: 1.45, color: '#343434', align: 'left', gapMm: 5, heightMm: 16 },
    color: { untaggedPolicy: 'reject', intent: 'relative-colorimetric', blackPointCompensation: true },
    output: { purpose: 'display', dpi: 300, format: 'tiff', depth: 16, profile: 'srgb', quality: 95 },
  }
}

const EPSILON = 1e-9
const MIN_CROP_SIZE = 0.0001
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value))

function object(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${path} must be an object`)
  return value as Record<string, unknown>
}

function number(value: unknown, path: string, low: number, high: number): number {
  if (!finite(value) || value < low || value > high)
    throw new Error(`${path} must be a finite number between ${low} and ${high}`)
  return value
}

function oneOf(value: unknown, choices: readonly unknown[], path: string): void {
  if (!choices.includes(value))
    throw new Error(`${path} is unsupported`)
}

function boolean(value: unknown, path: string): void {
  if (typeof value !== 'boolean')
    throw new Error(`${path} must be a boolean`)
}

function text(value: unknown, path: string, maxLength = 4000): void {
  if (typeof value !== 'string' || value.length > maxLength || value.includes('\0'))
    throw new Error(`${path} must be text of at most ${maxLength} characters`)
}

function color(value: unknown, path: string): void {
  if (typeof value !== 'string' || !/^#[\da-f]{6}$/i.test(value))
    throw new Error(`${path} must be a six-digit hexadecimal sRGB color`)
}

function insets(value: unknown, path: string, max = 500): void {
  const v = object(value, path)
  for (const side of ['top', 'right', 'bottom', 'left'])
    number(v[side], `${path}.${side}`, 0, max)
}

/** Strictly validate a document at IPC/project boundaries. Never silently migrate a future schema. */
export function validateFineArtDocument(value: unknown): FineArtDocument {
  const doc = object(value, 'document')
  if (doc.schemaVersion !== FINE_ART_SCHEMA_VERSION)
    throw new Error(`Unsupported fine-art document schema: ${String(doc.schemaVersion)}`)
  number(doc.revision, 'revision', 0, Number.MAX_SAFE_INTEGER)
  if (!Number.isInteger(doc.revision))
    throw new Error('revision must be an integer')

  const crop = object(doc.crop, 'crop')
  number(crop.rotation, 'crop.rotation', -3600, 3600)
  boolean(crop.flipX, 'crop.flipX')
  boolean(crop.flipY, 'crop.flipY')
  oneOf(crop.aspect, FINE_ART_ASPECT_PRESETS.map(v => v.id), 'crop.aspect')
  oneOf(crop.orientation, ['landscape', 'portrait'], 'crop.orientation')
  const rect = object(crop.rect, 'crop.rect')
  const x = number(rect.x, 'crop.rect.x', 0, 1)
  const y = number(rect.y, 'crop.rect.y', 0, 1)
  const w = number(rect.width, 'crop.rect.width', MIN_CROP_SIZE, 1)
  const h = number(rect.height, 'crop.rect.height', MIN_CROP_SIZE, 1)
  if (x + w > 1 + EPSILON || y + h > 1 + EPSILON)
    throw new Error('Crop must remain inside the rotated image bounding box')

  const page = object(doc.page, 'page')
  oneOf(page.preset, [...FINE_ART_PAGE_PRESETS.map(v => v.id), 'custom'], 'page.preset')
  const pageW = number(page.widthMm, 'page.widthMm', 10, 2000)
  const pageH = number(page.heightMm, 'page.heightMm', 10, 2000)
  insets(page.marginsMm, 'page.marginsMm', 2000)
  const margins = page.marginsMm as unknown as FineArtInsets
  if (margins.left + margins.right >= pageW || margins.top + margins.bottom >= pageH)
    throw new Error('Page margins leave no composition area')

  const mount = object(doc.mount, 'mount')
  oneOf(mount.style, ['window-mat', 'paper', 'float'], 'mount.style')
  insets(mount.paperBorderMm, 'mount.paperBorderMm')
  number(mount.overlapMm, 'mount.overlapMm', 0, 100)
  number(mount.floatGapMm, 'mount.floatGapMm', 0, 200)

  const paper = object(doc.paper, 'paper')
  oneOf(paper.preset, FINE_ART_PAPER_PRESETS.map(v => v.id), 'paper.preset')
  color(paper.color, 'paper.color')
  number(paper.texture, 'paper.texture', 0, 1)

  const mat = object(doc.mat, 'mat')
  oneOf(mat.preset, FINE_ART_MAT_PRESETS.map(v => v.id), 'mat.preset')
  color(mat.color, 'mat.color')
  number(mat.thicknessMm, 'mat.thicknessMm', 0, 10)
  number(mat.bevelMm, 'mat.bevelMm', 0, 10)
  number(mat.texture, 'mat.texture', 0, 1)

  const frame = object(doc.frame, 'frame')
  boolean(frame.enabled, 'frame.enabled')
  oneOf(frame.material, ['black-metal', 'natural-wood'], 'frame.material')
  number(frame.widthMm, 'frame.widthMm', 0.2, 100)
  color(frame.color, 'frame.color')

  const presentation = object(doc.presentation, 'presentation')
  color(presentation.background, 'presentation.background')
  number(presentation.paddingMm, 'presentation.paddingMm', 0, 200)
  boolean(presentation.shadows, 'presentation.shadows')
  boolean(presentation.textures, 'presentation.textures')
  number(presentation.seed, 'presentation.seed', 0, 0xFFFFFFFF)
  if (!Number.isInteger(presentation.seed))
    throw new Error('presentation.seed must be an integer')

  const metadata = object(doc.metadata, 'metadata')
  const fields = Object.keys(defaultFineArtDocument().metadata)
  for (const key of fields)
    text(metadata[key], `metadata.${key}`)
  const caption = object(doc.caption, 'caption')
  boolean(caption.enabled, 'caption.enabled')
  if (!Array.isArray(caption.fields) || caption.fields.length > fields.length
    || new Set(caption.fields).size !== caption.fields.length) {
    throw new Error('caption.fields must be a unique list of metadata fields')
  }
  for (const field of caption.fields)
    oneOf(field, fields, 'caption.fields')
  text(caption.fontFamily, 'caption.fontFamily', 160)
  if (!(caption.fontFamily as string).trim())
    throw new Error('caption.fontFamily cannot be empty')
  number(caption.fontSizePt, 'caption.fontSizePt', 4, 96)
  number(caption.lineHeight, 'caption.lineHeight', 1, 3)
  color(caption.color, 'caption.color')
  oneOf(caption.align, ['left', 'center', 'right'], 'caption.align')
  number(caption.gapMm, 'caption.gapMm', 0, 100)
  number(caption.heightMm, 'caption.heightMm', 0, 500)

  const policy = object(doc.color, 'color')
  oneOf(policy.untaggedPolicy, ['reject', 'assume-srgb'], 'color.untaggedPolicy')
  oneOf(policy.intent, ['relative-colorimetric', 'perceptual'], 'color.intent')
  boolean(policy.blackPointCompensation, 'color.blackPointCompensation')
  const output = object(doc.output, 'output')
  oneOf(output.purpose, ['display', 'print', 'plan'], 'output.purpose')
  number(output.dpi, 'output.dpi', 24, 1200)
  oneOf(output.format, ['jpeg', 'png', 'tiff'], 'output.format')
  oneOf(output.depth, [8, 16], 'output.depth')
  oneOf(output.profile, ['srgb', 'p3'], 'output.profile')
  number(output.quality, 'output.quality', 1, 100)
  if (!Number.isInteger(output.quality))
    throw new Error('output.quality must be an integer')
  if (output.format === 'jpeg' && output.depth !== 8)
    throw new Error('JPEG requires 8-bit output; choose PNG or TIFF for 16-bit')
  if (output.format === 'tiff' && output.depth !== 16)
    throw new Error('Fine Art TIFF output is 16-bit')
  return value as FineArtDocument
}

/** Continuous bounding box. Native renderers round only after measuring their rotated raster. */
export function expandedImageSize(source: FineArtSize, rotation: number): FineArtSize {
  if (![source.width, source.height].every(v => finite(v) && v > 0) || !finite(rotation))
    throw new Error('Invalid source dimensions or rotation')
  const angle = rotation * Math.PI / 180
  const snap = (value: number) => Math.abs(value) < 1e-12 ? 0 : Math.abs(value)
  const cos = snap(Math.cos(angle))
  const sin = snap(Math.sin(angle))
  return { width: source.width * cos + source.height * sin, height: source.width * sin + source.height * cos }
}

/** Clamp a drag result without changing a valid crop's dimensions. */
export function clampCrop(rect: FineArtRect): FineArtRect {
  if (![rect.x, rect.y, rect.width, rect.height].every(finite))
    throw new Error('Crop coordinates must be finite')
  const width = clamp(rect.width, MIN_CROP_SIZE, 1)
  const height = clamp(rect.height, MIN_CROP_SIZE, 1)
  return { x: clamp(rect.x, 0, 1 - width), y: clamp(rect.y, 0, 1 - height), width, height }
}

export function moveCrop(rect: FineArtRect, dx: number, dy: number): FineArtRect {
  if (![dx, dy].every(finite))
    throw new Error('Crop movement must be finite')
  return clampCrop({ ...rect, x: rect.x + dx, y: rect.y + dy })
}

/** factor > 1 zooms in. The anchor is a normalized point in the rotated image. */
export function zoomCrop(rect: FineArtRect, factor: number, anchor?: { x: number, y: number }): FineArtRect {
  if (!finite(factor) || factor <= 0)
    throw new Error('Crop zoom must be positive')
  const current = clampCrop(rect)
  const point = anchor ?? { x: current.x + current.width / 2, y: current.y + current.height / 2 }
  if (![point.x, point.y].every(finite))
    throw new Error('Zoom anchor must be finite')
  const scale = Math.max(
    MIN_CROP_SIZE / Math.min(current.width, current.height),
    Math.min(1 / factor, 1 / current.width, 1 / current.height),
  )
  const width = current.width * scale
  const height = current.height * scale
  return clampCrop({
    x: point.x - ((point.x - current.x) / current.width) * width,
    y: point.y - ((point.y - current.y) / current.height) * height,
    width,
    height,
  })
}

/** Fit the largest preset crop into the expanded image, preserving the current centre. */
export function fitCropAspect(
  source: FineArtSize,
  rotation: number,
  aspect: FineArtAspect,
  current: FineArtRect = { x: 0, y: 0, width: 1, height: 1 },
  orientation: 'landscape' | 'portrait' = 'landscape',
): FineArtRect {
  const preset = FINE_ART_ASPECT_PRESETS.find(v => v.id === aspect)
  if (!preset)
    throw new Error('Unknown crop aspect')
  if (aspect === 'original')
    return { x: 0, y: 0, width: 1, height: 1 }
  if (aspect === 'free')
    return clampCrop(current)
  const box = expandedImageSize(source, rotation)
  const ratio = orientation === 'portrait' ? 1 / preset.ratio! : preset.ratio!
  const normalizedRatio = ratio / (box.width / box.height)
  const width = Math.min(1, normalizedRatio)
  const height = Math.min(1, 1 / normalizedRatio)
  return clampCrop({ x: current.x + current.width / 2 - width / 2, y: current.y + current.height / 2 - height / 2, width, height })
}

/** Full source, original orientation and no mat overlap: a single explicit edge-preserving reset. */
export function resetFineArtCrop(document: FineArtDocument): FineArtDocument {
  return {
    ...document,
    crop: { ...defaultFineArtDocument().crop, rect: { x: 0, y: 0, width: 1, height: 1 } },
    mount: { ...document.mount, overlapMm: 0 },
  }
}

export function fineArtCaptionLines(document: FineArtDocument): string[] {
  if (!document.caption.enabled)
    return []
  return document.caption.fields.flatMap(key => document.metadata[key].split(/\r?\n/).map(v => v.trim()).filter(Boolean))
}

function inset(rect: FineArtRect, values: FineArtInsets, name: string): FineArtRect {
  const width = rect.width - values.left - values.right
  const height = rect.height - values.top - values.bottom
  if (width <= 0 || height <= 0)
    throw new Error(`${name} leaves no image area`)
  return { x: rect.x + values.left, y: rect.y + values.top, width, height }
}

const uniform = (amount: number): FineArtInsets => ({ top: amount, right: amount, bottom: amount, left: amount })

function fitInside(size: FineArtSize, rect: FineArtRect): FineArtRect {
  const scale = Math.min(rect.width / size.width, rect.height / size.height)
  const width = size.width * scale
  const height = size.height * scale
  return { x: rect.x + (rect.width - width) / 2, y: rect.y + (rect.height - height) / 2, width, height }
}

/** Shared native/interactive geometry. Crop, printed image, paper and window remain independent. */
export function calculateFineArtLayout(document: FineArtDocument, source: FineArtSize): FineArtLayout {
  const doc = validateFineArtDocument(document)
  const rotatedSource = expandedImageSize(source, doc.crop.rotation)
  const croppedSource = { width: rotatedSource.width * doc.crop.rect.width, height: rotatedSource.height * doc.crop.rect.height }
  const display = doc.output.purpose === 'display'
  const frameWidth = doc.output.purpose !== 'print' && doc.frame.enabled ? doc.frame.widthMm : 0
  const padding = display ? doc.presentation.paddingMm : 0
  const origin = padding + frameWidth
  const page = { x: origin, y: origin, width: doc.page.widthMm, height: doc.page.heightMm }
  const available = inset(page, doc.page.marginsMm, 'Page margins')
  const lines = fineArtCaptionLines(doc)
  const captionHeight = lines.length ? Math.max(doc.caption.heightMm, lines.length * doc.caption.fontSizePt * 25.4 / 72 * doc.caption.lineHeight) : 0
  const captionGap = captionHeight ? doc.caption.gapMm : 0
  const imageSpace = { ...available, height: available.height - captionHeight - captionGap }
  if (imageSpace.height <= 0)
    throw new Error('Caption leaves no image area; reduce text, font size or reserved height')
  const floatGap = doc.mount.style === 'float' ? doc.mount.floatGapMm : 0
  const slot = inset(imageSpace, uniform(floatGap), 'Float gap')
  const image = fitInside(croppedSource, inset(slot, doc.mount.paperBorderMm, 'Paper borders'))
  const border = doc.mount.paperBorderMm
  const paper = doc.mount.style === 'paper'
    ? { ...page }
    : { x: image.x - border.left, y: image.y - border.top, width: image.width + border.left + border.right, height: image.height + border.top + border.bottom }
  const window = doc.mount.style === 'window-mat' ? inset(paper, uniform(doc.mount.overlapMm), 'Mat overlap') : null
  const frameOuter = frameWidth ? { x: padding, y: padding, width: page.width + frameWidth * 2, height: page.height + frameWidth * 2 } : null
  const caption = captionHeight ? { x: available.x, y: available.y + available.height - captionHeight, width: available.width, height: captionHeight } : null
  const imageDpi = Math.min(croppedSource.width / image.width, croppedSource.height / image.height) * 25.4
  const warnings: string[] = []
  if (window && (window.x > image.x + EPSILON || window.y > image.y + EPSILON
    || window.x + window.width < image.x + image.width - EPSILON || window.y + window.height < image.y + image.height - EPSILON)) {
    warnings.push('The mat opening covers part of the image. Reduce overlap or use Preserve all edges.')
  }
  if (Math.abs(doc.crop.rotation % 90) > EPSILON)
    warnings.push('Arbitrary rotation exposes empty corners in the expanded image. Keeping the full bounding box preserves source edges.')
  if (imageDpi < 150)
    warnings.push(`The image supplies about ${Math.round(imageDpi)} pixels per inch at this print size.`)
  return {
    widthMm: page.width + origin * 2,
    heightMm: page.height + origin * 2,
    page,
    available,
    paper,
    image,
    window,
    frameOuter,
    caption,
    rotatedSource,
    croppedSource,
    imageDpi,
    warnings,
  }
}

export function toMillimetres(value: number, unit: 'mm' | 'cm' | 'in' | 'px', dpi = 300): number {
  if (!finite(value) || !finite(dpi) || dpi <= 0)
    throw new Error('Invalid physical measurement')
  return value * (unit === 'in' ? 25.4 : unit === 'cm' ? 10 : unit === 'px' ? 25.4 / dpi : 1)
}

export function fromMillimetres(value: number, unit: 'mm' | 'cm' | 'in' | 'px', dpi = 300): number {
  return value / toMillimetres(1, unit, dpi)
}
