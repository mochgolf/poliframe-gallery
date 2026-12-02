import type { BrowserWindow } from 'electron'
import type { FineArtDocument } from '../../shared/fine-art'
import type { FineArtPreview } from '../../shared/fine-art-api'
import type { AssetRegistry } from '../services/assets'
import type { RenderJobs } from '../services/render-jobs'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { dialog } from 'electron'
import { calculateFineArtLayout, validateFineArtDocument } from '../../shared/fine-art'
import { publishFineArtFiles } from '../services/fine-art-export'
import { assertDistinctDestination, atomicJson, fileSha256, openFineArtProject, saveFineArtProject } from '../services/fine-art-projects'

interface Dependencies {
  getWindow: () => BrowserWindow
  assets: AssetRegistry
  jobs: RenderJobs
  resources: string
  scratchRoot: string
}

export function registerFineArtHandlers(
  handle: (channel: string, fn: (...args: any[]) => unknown) => void,
  { getWindow, assets, jobs, resources, scratchRoot }: Dependencies,
) {
  let exporting = false
  let committing = false
  let generation = 0
  let exportSettled: Promise<void> | undefined
  let settleExport: (() => void) | undefined
  const imageFilters = [{ name: 'ICC RGB images', extensions: ['jpg', 'jpeg', 'png', 'tif', 'tiff', 'webp'] }]
  const projectFilters = [{ name: 'Poliframe Fine Art project', extensions: ['json'] }]

  function source(photoId: unknown) {
    if (typeof photoId !== 'string' || photoId.length > 128)
      throw new Error('无效的图像引用。')
    const asset = assets.all([photoId])[0]!
    if (!asset.color)
      throw new Error('请通过专业装裱导入此图片，以记录 ICC 和原图哈希。')
    return asset
  }

  handle('fine-art:import', async (paths: unknown, policy: unknown = 'reject') => {
    if (policy !== 'reject' && policy !== 'assume-srgb')
      throw new Error('无效的缺失 ICC 处理策略。')
    let files: string[]
    if (paths === undefined) {
      const selected = await dialog.showOpenDialog(getWindow(), { properties: ['openFile'], filters: imageFilters })
      files = selected.canceled ? [] : selected.filePaths
    }
    else {
      if (!Array.isArray(paths) || paths.length > 1 || paths.some(file => typeof file !== 'string'))
        throw new Error('第一版每个工程使用一张原图。请一次导入一张图片。')
      files = paths
    }
    const photos = []
    const errors = []
    for (const file of files) {
      try {
        photos.push(await assets.importFineArt(file, policy))
      }
      catch (error) { errors.push(`${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}`) }
    }
    return { photos, errors }
  })

  handle('fine-art:preview', async (value: unknown, photoId: unknown, maxSize: unknown = 1600, quality: unknown = 'interactive'): Promise<FineArtPreview> => {
    const document = validateFineArtDocument(value)
    const asset = source(photoId)
    if (typeof maxSize !== 'number' || !Number.isFinite(maxSize))
      throw new Error('无效的预览尺寸。')
    if (quality !== 'interactive' && quality !== 'reference')
      throw new Error('无效的预览精度。')
    await mkdir(scratchRoot, { recursive: true })
    const scratchDir = await mkdtemp(path.join(scratchRoot, 'poliframe-fa-preview-'))
    try {
      return await jobs.request<FineArtPreview>('preview', {
        document,
        sourceFile: asset.path,
        sourceSha256: asset.color!.sourceSha256,
        resources,
        scratchDir,
        maxSize: Math.round(Math.max(256, Math.min(1600, maxSize))),
        previewQuality: quality,
        cacheRoot: path.join(scratchRoot, 'sources'),
      })
    }
    finally { await rm(scratchDir, { recursive: true, force: true }) }
  })

  handle('fine-art:save-project', async (value: unknown, photoId: unknown) => {
    const document = validateFineArtDocument(value)
    const asset = source(photoId)
    const selected = await dialog.showSaveDialog(getWindow(), {
      defaultPath: `${path.parse(asset.name).name}.pfart.json`,
      filters: projectFilters,
    })
    if (selected.canceled || !selected.filePath)
      return { status: 'cancelled' }
    // Keep a predictable extension for the portable asset folder convention.
    const destination = /\.json$/i.test(selected.filePath) ? selected.filePath : `${selected.filePath}.pfart.json`
    await saveFineArtProject(destination, document, asset.path, asset.color!.sourceSha256)
    return { status: 'saved', path: destination }
  })

  handle('fine-art:open-project', async () => {
    const selected = await dialog.showOpenDialog(getWindow(), { properties: ['openFile'], filters: projectFilters })
    if (selected.canceled || !selected.filePaths[0])
      return { status: 'cancelled' }
    const projectFile = selected.filePaths[0]
    const { project, sourceFile } = await openFineArtProject(projectFile)
    const photo = await assets.importFineArt(sourceFile, project.document.color.untaggedPolicy)
    return { status: 'opened', document: project.document, photo: { ...photo, name: project.source.originalName }, path: projectFile }
  })

  async function cancelExport() {
    if (committing)
      throw new Error('文件已进入最终保存阶段，无法再取消。请等待保存完成。')
    generation++
    await jobs.cancelExport()
  }
  async function invalidateExports() {
    if (!committing)
      await cancelExport()
    await exportSettled
  }
  handle('fine-art:cancel', cancelExport)
  handle('fine-art:export', async (value: unknown, photoId: unknown) => {
    const document: FineArtDocument = validateFineArtDocument(value)
    const asset = source(photoId)
    if (exporting)
      throw new Error('已有输出任务正在运行。')
    exporting = true
    exportSettled = new Promise<void>((resolve) => {
      settleExport = resolve
    })
    const current = ++generation
    let scratchDir: string | undefined
    try {
      const isPlan = document.output.purpose === 'plan'
      const ext = isPlan ? 'plan.json' : document.output.format === 'jpeg' ? 'jpg' : document.output.format === 'tiff' ? 'tiff' : 'png'
      const selected = await dialog.showSaveDialog(getWindow(), {
        defaultPath: `${path.parse(asset.name).name}-framed.${ext}`,
        filters: [{ name: isPlan ? 'Measured framing plan (JSON)' : document.output.format.toUpperCase(), extensions: [ext.split('.').at(-1)!] }],
      })
      if (selected.canceled || !selected.filePath || current !== generation)
        return { status: 'cancelled' }
      let destination = selected.filePath
      if (!path.extname(destination)) {
        destination = `${destination}.${ext}`
        // The save dialog did not see the inferred filename. Confirm an existing
        // target explicitly rather than overwriting a different file silently.
        const exists = await stat(destination).then(() => true).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT')
            throw error
          return false
        })
        if (exists) {
          const replace = await dialog.showMessageBox(getWindow(), {
            type: 'question',
            buttons: ['取消', '替换'],
            defaultId: 0,
            cancelId: 0,
            title: '确认输出文件',
            message: `${path.basename(destination)} 已存在。是否替换？`,
          })
          if (replace.response !== 1)
            return { status: 'cancelled' }
        }
      }
      const allowedExtensions = isPlan ? ['.json'] : document.output.format === 'jpeg' ? ['.jpg', '.jpeg'] : document.output.format === 'tiff' ? ['.tif', '.tiff'] : ['.png']
      if (!allowedExtensions.includes(path.extname(destination).toLowerCase()))
        throw new Error(`文件扩展名应为 ${allowedExtensions.join(' / ')}，请使文件名与所选输出格式一致。`)
      await assertDistinctDestination(destination, asset.path)
      await assertDistinctDestination(`${destination}.render.json`, asset.path)
      if (await fileSha256(asset.path) !== asset.color!.sourceSha256)
        throw new Error('原图自导入后发生变化。请重新导入。')
      if (current !== generation)
        return { status: 'cancelled' }
      if (isPlan) {
        const layout = calculateFineArtLayout(document, asset)
        committing = true
        await atomicJson(destination, {
          format: 'poliframe-fine-art-plan',
          version: 1,
          units: 'mm',
          document,
          layout,
          sourceSha256: asset.color!.sourceSha256,
          note: 'Measured design; verify frame rebate, material tolerances and cut dimensions with the framer before fabrication.',
        })
        return { status: 'saved', path: destination }
      }
      scratchDir = await mkdtemp(path.join(path.dirname(destination), '.poliframe-fa-'))
      const stagedImage = path.join(scratchDir, `output.${ext}`)
      const result = await jobs.request<{ manifest: Record<string, unknown> }>('export', {
        document,
        sourceFile: asset.path,
        sourceSha256: asset.color!.sourceSha256,
        resources,
        scratchDir,
        destination: stagedImage,
      })
      if (current !== generation)
        return { status: 'cancelled' }
      const stagedRecord = path.join(scratchDir, 'render.json')
      await writeFile(stagedRecord, `${JSON.stringify({
        ...result.manifest,
        outputFileName: path.basename(destination),
        outputFileSha256: await fileSha256(stagedImage),
      }, null, 2)}\n`, { flag: 'wx' })
      if (current !== generation)
        return { status: 'cancelled' }
      committing = true
      await publishFineArtFiles(stagedImage, stagedRecord, destination)
      return { status: 'saved', path: destination, manifestPath: `${destination}.render.json` }
    }
    catch (error) {
      if (current !== generation)
        return { status: 'cancelled' }
      throw error
    }
    finally {
      try {
        if (scratchDir)
          await rm(scratchDir, { recursive: true, force: true })
      }
      finally {
        committing = false
        exporting = false
        settleExport?.()
        settleExport = undefined
        exportSettled = undefined
      }
    }
  })
  return { invalidateExports }
}
