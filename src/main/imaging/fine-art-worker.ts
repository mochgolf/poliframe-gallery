import type { FineArtDocument } from '../../shared/fine-art'
import { parentPort } from 'node:worker_threads'
import { fileSha256 } from '../services/fine-art-projects'
import { inspectFineArtPreviewSource } from './fine-art-color'
import { importFineArtPreview } from './fine-art-preview-source'
import { exportFineArt, renderFineArt } from './fine-art-renderer'

interface FineArtJob {
  id: number
  type: 'preview' | 'export' | 'import'
  document: FineArtDocument
  sourceFile: string
  sourceSha256: string
  resources: string
  scratchDir: string
  destination?: string
  maxSize?: number
  previewQuality?: 'interactive' | 'reference'
  cacheRoot?: string
  policy?: 'reject' | 'assume-srgb'
}

parentPort!.on('message', async (job: FineArtJob) => {
  try {
    if (job.type === 'import') {
      const result = await importFineArtPreview(job.sourceFile, job.policy ?? 'reject', job.cacheRoot!, 1200, job.scratchDir)
      parentPort!.postMessage({ id: job.id, result })
      return
    }
    const sourceSha = job.type === 'preview' && job.previewQuality === 'interactive'
      ? (await inspectFineArtPreviewSource(job.sourceFile)).sourceSha256
      : await fileSha256(job.sourceFile)
    if (sourceSha !== job.sourceSha256)
      throw new Error('原图自导入后发生变化。请重新导入，避免基于过期预览输出。')
    const options = {
      resources: job.resources,
      scratchDir: job.scratchDir,
      maxSize: job.maxSize,
      previewQuality: job.previewQuality,
      previewCacheRoot: job.cacheRoot,
    }
    if (job.type === 'preview') {
      const result = await renderFineArt(job.document, job.sourceFile, options)
      parentPort!.postMessage({
        id: job.id,
        result: {
          dataUrl: `data:${result.mimeType};base64,${result.data.toString('base64')}`,
          layout: result.layout,
          warnings: result.warnings,
          manifest: result.manifest,
          elapsedMs: result.elapsedMs,
          cacheHit: result.cacheHit,
          quality: job.previewQuality ?? 'reference',
        },
      })
    }
    else {
      const result = await exportFineArt(job.document, job.sourceFile, job.destination!, options)
      if (await fileSha256(job.sourceFile) !== job.sourceSha256)
        throw new Error('导出过程中原图发生变化，已放弃该输出。')
      parentPort!.postMessage({ id: job.id, result })
    }
  }
  catch (error) {
    parentPort!.postMessage({ id: job.id, error: error instanceof Error ? error.message : String(error) })
  }
})
