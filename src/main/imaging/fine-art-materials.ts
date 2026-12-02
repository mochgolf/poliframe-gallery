import type { FineArtDocument, FineArtLayout, FineArtRect } from '../../shared/fine-art'

/** Small scalar surface variation, evaluated in physical mm, not output pixels. */
export interface FineArtTexture {
  kind: 'cotton' | 'baryta' | 'rc' | 'mat' | 'wood' | 'metal'
  seed: number
  wavelengthMm: number
  /** Maximum relative variation in linear-light surface reflectance. */
  amplitude: number
}

export interface FineArtSurfaceLayer {
  kind: 'surface'
  id: string
  rect: FineArtRect
  cutout?: FineArtRect
  /** An sRGB color. The native renderer converts this once to its working space. */
  color: string
  texture?: FineArtTexture
}

export interface FineArtShadowLayer {
  kind: 'shadow'
  id: string
  rect: FineArtRect
  color: string
  opacity: number
  offsetXMm: number
  offsetYMm: number
  /** Gaussian sigma in mm; not a CSS filter radius. */
  sigmaMm: number
}

export interface FineArtBevelLayer {
  kind: 'bevel'
  id: string
  /** The clear opening. The bevel extends OUTSIDE this rectangle onto the mat. */
  opening: FineArtRect
  widthMm: number
  lightColor: string
  darkColor: string
  opacity: number
}

export type FineArtMaterialLayer = FineArtSurfaceLayer | FineArtShadowLayer | FineArtBevelLayer

export interface FineArtMaterialPlan {
  background: string
  beforeImage: FineArtMaterialLayer[]
  afterImage: FineArtMaterialLayer[]
  /** The photograph is clipped only by the actual opening in display mode. */
  imageClip: FineArtRect | null
}

function paperTexture(doc: FineArtDocument): FineArtTexture {
  const preset = {
    'cotton-matte': { kind: 'cotton' as const, wavelengthMm: 0.28, amplitude: 0.018 },
    'baryta': { kind: 'baryta' as const, wavelengthMm: 0.13, amplitude: 0.008 },
    'rc': { kind: 'rc' as const, wavelengthMm: 0.09, amplitude: 0.004 },
  }[doc.paper.preset]
  return { ...preset, amplitude: preset.amplitude * doc.paper.texture, seed: (doc.presentation.seed + 17) >>> 0 }
}

/**
 * Render-independent layer descriptions. No source photograph is rasterized here.
 * Print/plan deliberately produce a plain white sheet, image and native caption;
 * paper tint, texture, simulated mat, frame and all shadows are display effects.
 */
export function buildFineArtMaterialPlan(doc: FineArtDocument, layout: FineArtLayout): FineArtMaterialPlan {
  if (doc.output.purpose !== 'display')
    return { background: '#ffffff', beforeImage: [], afterImage: [], imageClip: null }

  const beforeImage: FineArtMaterialLayer[] = []
  const afterImage: FineArtMaterialLayer[] = []
  const textures = doc.presentation.textures
  const matTexture: FineArtTexture = { kind: 'mat', wavelengthMm: 0.42, amplitude: 0.012 * doc.mat.texture, seed: (doc.presentation.seed + 43) >>> 0 }
  const outer = layout.frameOuter ?? layout.page
  if (doc.presentation.shadows) {
    beforeImage.push({
      kind: 'shadow',
      id: 'wall-shadow',
      rect: outer,
      color: '#000000',
      opacity: 0.13,
      offsetXMm: 0.6,
      offsetYMm: 1.2,
      sigmaMm: 2.2,
    })
  }

  if (doc.mount.style !== 'paper') {
    beforeImage.push({
      kind: 'surface',
      id: 'backing',
      rect: layout.page,
      color: doc.mat.color,
      ...(textures ? { texture: matTexture } : {}),
    })
  }

  if (doc.mount.style === 'float' && doc.presentation.shadows) {
    beforeImage.push({
      kind: 'shadow',
      id: 'float-shadow',
      rect: layout.paper,
      color: '#000000',
      opacity: 0.16,
      offsetXMm: 0.35,
      offsetYMm: 0.8,
      sigmaMm: 1.25,
    })
  }
  beforeImage.push({
    kind: 'surface',
    id: 'paper',
    rect: layout.paper,
    color: doc.paper.color,
    ...(textures ? { texture: paperTexture(doc) } : {}),
  })

  if (doc.mount.style === 'window-mat' && layout.window) {
    afterImage.push({
      kind: 'surface',
      id: 'window-mat',
      rect: layout.page,
      cutout: layout.window,
      color: doc.mat.color,
      ...(textures ? { texture: matTexture } : {}),
    })
    const bevel = Math.min(doc.mat.bevelMm, doc.mat.thicknessMm)
    if (bevel > 0) {
      afterImage.push({
        kind: 'bevel',
        id: 'window-bevel',
        opening: layout.window,
        widthMm: bevel,
        lightColor: '#ffffff',
        darkColor: '#000000',
        opacity: 0.12,
      })
    }
  }
  if (layout.frameOuter) {
    afterImage.push({
      kind: 'surface',
      id: 'frame',
      rect: layout.frameOuter,
      cutout: layout.page,
      color: doc.frame.color,
      ...(textures
        ? { texture: {
            kind: doc.frame.material === 'natural-wood' ? 'wood' as const : 'metal' as const,
            seed: (doc.presentation.seed + 101) >>> 0,
            wavelengthMm: doc.frame.material === 'natural-wood' ? 1.8 : 0.12,
            amplitude: doc.frame.material === 'natural-wood' ? 0.035 : 0.002,
          } }
        : {}),
    })
  }
  return { background: doc.presentation.background, beforeImage, afterImage, imageClip: layout.window }
}

function hash(x: number, y: number, seed: number): number {
  let value = Math.imul(x | 0, 0x1F123BB5) ^ Math.imul(y | 0, 0x5F356495) ^ seed
  value = Math.imul(value ^ (value >>> 15), 0x2C1B3C6D)
  value = Math.imul(value ^ (value >>> 12), 0x297A2D39)
  return ((value ^ (value >>> 15)) >>> 0) / 0xFFFFFFFF * 2 - 1
}

const smooth = (value: number) => value * value * (3 - 2 * value)
const mix = (a: number, b: number, weight: number) => a + (b - a) * weight

function noise(x: number, y: number, seed: number): number {
  const left = Math.floor(x)
  const top = Math.floor(y)
  const fx = smooth(x - left)
  const fy = smooth(y - top)
  return mix(
    mix(hash(left, top, seed), hash(left + 1, top, seed), fx),
    mix(hash(left, top + 1, seed), hash(left + 1, top + 1, seed), fx),
    fy,
  )
}

/**
 * Deterministic multiplier delta: output reflectance = base * (1 + delta).
 * Coordinates are relative to the physical surface's top-left. For a wood frame,
 * pass the surface rectangle so grain follows the nearest rail with miter joins.
 * This can be sampled on a small physical grid and interpolated by a native backend.
 */
export function sampleFineArtTexture(texture: FineArtTexture, xMm: number, yMm: number, surface?: FineArtRect): number {
  if (texture.amplitude <= 0)
    return 0
  const x = xMm / texture.wavelengthMm
  const y = yMm / texture.wavelengthMm
  let value: number
  if (texture.kind === 'wood') {
    const nearHorizontal = surface
      ? Math.min(yMm, surface.height - yMm) <= Math.min(xMm, surface.width - xMm)
      : false
    const across = nearHorizontal ? y : x
    const along = nearHorizontal ? x : y
    const warp = noise(across * 0.18, along * 0.035, texture.seed) * 0.24
    value = Math.sin((across + warp) * Math.PI * 2) * 0.65 + noise(across * 1.7, along * 0.12, texture.seed + 1) * 0.35
  }
  else {
    const stretch = texture.kind === 'cotton' ? 1.7 : texture.kind === 'metal' ? 5 : 1
    value = noise(x, y * stretch, texture.seed) * 0.78 + noise(x * 2.9, y * 2.9, texture.seed + 1) * 0.22
  }
  return value * texture.amplitude
}

/** Signed distance from a point to a rectangle; useful for native feathered shadows. */
export function signedRectDistance(rect: FineArtRect, xMm: number, yMm: number): number {
  const dx = Math.abs(xMm - rect.x - rect.width / 2) - rect.width / 2
  const dy = Math.abs(yMm - rect.y - rect.height / 2) - rect.height / 2
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0)
}
