import type { Photo } from './contracts'
import type { FineArtDocument, FineArtLayout } from './fine-art'
import type { FineArtGearApi } from './fine-art-gear'

export interface FineArtSourceInfo {
  depth: 'uchar' | 'ushort'
  tagged: boolean
  profileSha256: string | null
  sourceSha256: string
  sourceBytes: number
  assumedSrgb: boolean
}

export interface FineArtPreview {
  dataUrl: string
  layout: FineArtLayout
  warnings: string[]
  manifest?: Record<string, unknown>
  quality?: 'interactive' | 'reference'
  elapsedMs?: number
  cacheHit?: boolean
}

export interface FineArtApi {
  gear: FineArtGearApi
  importImage: (
    paths?: string[],
    untaggedPolicy?: 'reject' | 'assume-srgb',
  ) => Promise<{ photos: Photo[], errors: string[] }>
  preview: (document: FineArtDocument, photoId: string, maxSize?: number, quality?: 'interactive' | 'reference') => Promise<FineArtPreview>
  export: (document: FineArtDocument, photoId: string) => Promise<{
    status: 'saved' | 'cancelled'
    path?: string
    manifestPath?: string
  }>
  cancelExport: () => Promise<void>
  saveProject: (document: FineArtDocument, photoId: string) => Promise<{
    status: 'saved' | 'cancelled'
    path?: string
  }>
  openProject: () => Promise<{
    status: 'opened' | 'cancelled'
    document?: FineArtDocument
    photo?: Photo
    path?: string
  }>
}
