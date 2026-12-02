import type { FineArtDocument } from '../../shared/fine-art'
import { parentPort } from 'node:worker_threads'
import { fileSha256 } from '../services/fine-art-projects'
import { exportFineArt, renderFineArt } from './fine-art-renderer'

interface FineArtJob {
  id: number
  type: 'preview' | 'export'
  document: FineArtDocument
  sourceFile: string
  sourceSha256: string
  resources: string
  scratchDir: string
  destination?: string
  maxSize?: number
}

parentPort!.on('message', async (job: FineArtJob) => {
  try {
    if (await fileSha256(job.sourceFile) !== job.sourceSha256)
      throw new Error('原图自导入后发生变化。请重新导入，避免基于过期预览输出。')
    const options = { resources: job.resources, scratchDir: job.scratchDir, maxSize: job.maxSize }
    if (job.type === 'preview') {
      const result = await renderFineArt(job.document, job.sourceFile, options)
      parentPort!.postMessage({
        id: job.id,
        result: {
          dataUrl: `data:${result.mimeType};base64,${result.data.toString('base64')}`,
          layout: result.layout,
          warnings: result.warnings,
          manifest: result.manifest,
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
