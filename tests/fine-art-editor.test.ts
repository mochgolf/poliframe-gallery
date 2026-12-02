// @vitest-environment happy-dom
import type { AppApi, Photo } from '../src/shared/contracts'
import type { FineArtDocument } from '../src/shared/fine-art'
import type { FineArtPreview } from '../src/shared/fine-art-api'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import { useFineArtEditor } from '../src/renderer/composables/useFineArtEditor'
import { calculateFineArtLayout, defaultFineArtDocument } from '../src/shared/fine-art'

const cleanups: (() => void)[] = []
beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse())
    cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  Reflect.deleteProperty(window, 'poliframe')
})

const source: Photo = {
  id: 'source-1',
  name: 'scan.tiff',
  width: 4000,
  height: 3200,
  thumbnail: 'data:,unit-test-reference',
  exif: { camera: 'Imported camera' },
}

function nativeResult(document: FineArtDocument): FineArtPreview {
  return {
    dataUrl: `data:,test-revision-${document.revision}`,
    layout: calculateFineArtLayout(document, source),
    warnings: [],
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function settle() {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve()
    await nextTick()
  }
}

function setup() {
  const api = {
    fineArt: {
      importImage: vi.fn(async (_paths?: string[], _policy?: 'reject' | 'assume-srgb') => ({ photos: [source], errors: [] as string[] })),
      preview: vi.fn(async (document: FineArtDocument, _photoId: string, _size?: number, quality?: 'interactive' | 'reference'): Promise<FineArtPreview> => ({ ...nativeResult(document), quality })),
      saveProject: vi.fn(async (_document: FineArtDocument, _photoId: string): Promise<{ status: 'saved' | 'cancelled', path?: string }> => ({ status: 'saved', path: '/projects/example.poliframe.json' })),
      openProject: vi.fn(async (): Promise<{ status: 'opened' | 'cancelled', document?: FineArtDocument, photo?: Photo, path?: string }> => ({ status: 'cancelled' })),
      export: vi.fn(async (_document: FineArtDocument, _photoId: string): Promise<{ status: 'saved' | 'cancelled', path?: string }> => ({ status: 'saved', path: '/exports/example.tiff' })),
      cancelExport: vi.fn(async () => {}),
    },
    releaseImages: vi.fn(async (_ids: string[]) => {}),
    revealFile: vi.fn(async (_path: string) => {}),
    droppedFilePath: vi.fn((file: File) => file.name),
  }
  Object.defineProperty(window, 'poliframe', { value: api as unknown as AppApi, configurable: true, writable: true })
  let editor!: ReturnType<typeof useFineArtEditor>
  const app = createApp({
    setup() {
      editor = useFineArtEditor()
      return () => null
    },
  })
  const container = document.createElement('div')
  app.mount(container)
  cleanups.push(() => app.unmount())
  return { editor, api }
}

it('rejects untagged input by default and only passes assume-srgb after an explicit user choice', async () => {
  const { editor, api } = setup()
  api.fineArt.importImage.mockResolvedValueOnce({ photos: [], errors: ['The image has no ICC profile.'] })
  editor.requestImport(['/input/untagged.tiff'])
  await settle()
  expect(api.fineArt.importImage).toHaveBeenLastCalledWith(['/input/untagged.tiff'], 'reject')
  expect(editor.photo).toBeNull()
  expect(editor.error).toContain('ICC')
  editor.importPolicy = 'assume-srgb'
  editor.requestImport(['/input/untagged.tiff'])
  await settle()
  expect(api.fineArt.importImage).toHaveBeenLastCalledWith(['/input/untagged.tiff'], 'assume-srgb')
  expect(editor.document.color.untaggedPolicy).toBe('assume-srgb')
  expect(editor.importPolicy).toBe('reject')
  expect(editor.photo?.id).toBe(source.id)
})

it('coalesces a drag into one undo entry and determines dirty state from saved content, not revision', async () => {
  const { editor } = setup()
  editor.requestImport()
  await settle()
  await editor.saveProject()
  expect(editor.dirty).toBe(false)
  editor.beginInteraction()
  for (const angle of [0.1, 0.2, 0.35])
    editor.update((doc) => { doc.crop.rotation = angle })
  editor.endInteraction()
  expect(editor.dirty).toBe(true)
  editor.undo()
  expect(editor.document.crop.rotation).toBe(0)
  expect(editor.canUndo).toBe(false)
  expect(editor.dirty).toBe(false)
  editor.redo()
  expect(editor.document.crop.rotation).toBe(0.35)
  expect(editor.dirty).toBe(true)
})

it('serializes native preview requests and refuses a stale result after newer edits', async () => {
  const { editor, api } = setup()
  const first = deferred<FineArtPreview>()
  const second = deferred<FineArtPreview>()
  api.fineArt.preview.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise)
  editor.requestImport()
  await settle()
  await vi.advanceTimersByTimeAsync(200)
  expect(api.fineArt.preview).toHaveBeenCalledTimes(1)
  const initial = api.fineArt.preview.mock.calls[0][0]
  editor.update((doc) => {
    doc.metadata.title = 'A newer composition'
  })
  await settle()
  await vi.advanceTimersByTimeAsync(200)
  expect(api.fineArt.preview).toHaveBeenCalledTimes(1)
  first.resolve(nativeResult(initial))
  await settle()
  expect(editor.preview).toBeNull()
  expect(api.fineArt.preview).toHaveBeenCalledTimes(2)
  const latest = api.fineArt.preview.mock.calls[1][0]
  expect(latest.metadata.title).toBe('A newer composition')
  second.resolve(nativeResult(latest))
  await settle()
  expect(editor.preview?.dataUrl).toBe(`data:,test-revision-${latest.revision}`)
  expect(editor.previewCurrent).toBe(true)
  expect(editor.rendering).toBe(false)
})

it('keeps a long crop gesture interactive and submits only the final native preview', async () => {
  const { editor, api } = setup()
  editor.requestImport()
  await settle()
  await vi.advanceTimersByTimeAsync(200)
  expect(api.fineArt.preview).toHaveBeenCalledTimes(1)
  editor.beginInteraction()
  for (let step = 1; step <= 20; step++) {
    editor.update((doc) => {
      doc.crop.rect = { x: step / 100, y: 0.1, width: 0.7, height: 0.7 }
    })
    await settle()
    await vi.advanceTimersByTimeAsync(200)
  }
  expect(editor.interacting).toBe(true)
  expect(api.fineArt.preview).toHaveBeenCalledTimes(1)
  expect(editor.previewCurrent).toBe(false)
  editor.endInteraction()
  await settle()
  await vi.advanceTimersByTimeAsync(200)
  expect(editor.interacting).toBe(false)
  expect(api.fineArt.preview).toHaveBeenCalledTimes(2)
  expect(api.fineArt.preview.mock.lastCall?.[0].crop.rect.x).toBe(0.2)
  expect(api.fineArt.preview.mock.lastCall?.[3]).toBe('interactive')
  expect(editor.previewCurrent).toBe(true)
})

it('switches to reference sampling without changing project settings or accepting a stale quality', async () => {
  const { editor, api } = setup()
  const first = deferred<FineArtPreview>()
  api.fineArt.preview.mockImplementationOnce(() => first.promise)
  editor.requestImport()
  await settle()
  await vi.advanceTimersByTimeAsync(200)
  const before = JSON.stringify(editor.document)
  editor.previewQuality = 'reference'
  await settle()
  await vi.advanceTimersByTimeAsync(200)
  first.resolve({ ...nativeResult(editor.document), quality: 'interactive' })
  await settle()
  expect(api.fineArt.preview.mock.lastCall?.[3]).toBe('reference')
  expect(editor.preview?.quality).toBe('reference')
  expect(editor.previewCurrent).toBe(true)
  expect(JSON.stringify(editor.document)).toBe(before)
})

it('does not lose new edits during an asynchronous save or continue a replacement after a cancelled save', async () => {
  const { editor, api } = setup()
  editor.requestImport()
  await settle()
  const save = deferred<{ status: 'saved', path: string }>()
  api.fineArt.saveProject.mockImplementationOnce(() => save.promise)
  const saving = editor.saveProject()
  editor.update((doc) => {
    doc.metadata.title = 'Changed while saving'
  })
  save.resolve({ status: 'saved', path: '/projects/earlier.json' })
  await saving
  expect(editor.dirty).toBe(true)
  editor.requestOpen()
  expect(editor.pendingAction).toBe('open')
  api.fineArt.saveProject.mockResolvedValueOnce({ status: 'cancelled' })
  await editor.continuePending(true)
  expect(api.fineArt.openProject).not.toHaveBeenCalled()
  expect(editor.pendingAction).toBe('open')
  expect(editor.document.metadata.title).toBe('Changed while saving')
})

it('opens a saved document unchanged, clears old history, and releases replaced and unused assets', async () => {
  const { editor, api } = setup()
  api.fineArt.importImage.mockResolvedValueOnce({ photos: [source, { ...source, id: 'unused' }], errors: [] })
  editor.requestImport()
  await settle()
  expect(api.releaseImages).toHaveBeenCalledWith(['unused'])
  editor.update((doc) => {
    doc.frame.widthMm = 8
  })
  const saved = defaultFineArtDocument()
  saved.crop.rotation = 0.75
  saved.metadata.title = 'Loaded title'
  api.fineArt.openProject.mockResolvedValueOnce({ status: 'opened', document: saved, photo: { ...source, id: 'opened-source' }, path: '/projects/saved.json' })
  editor.requestOpen()
  await editor.continuePending(false)
  await settle()
  expect(editor.document).toEqual(saved)
  expect(editor.dirty).toBe(false)
  expect(editor.canUndo).toBe(false)
  expect(api.releaseImages).toHaveBeenCalledWith([source.id])
})

it('reuses mounting settings for a replacement while clearing identity, crop and previous untagged consent', async () => {
  const { editor, api } = setup()
  editor.importPolicy = 'assume-srgb'
  editor.requestImport()
  await settle()
  editor.update((doc) => {
    doc.frame.widthMm = 7
    doc.caption.enabled = true
    doc.caption.fontSizePt = 10
    doc.output.dpi = 150
    doc.metadata.title = 'Previous work'
    doc.metadata.film = 'Previous film'
    doc.crop.rotation = 2.5
    doc.crop.rect = { x: 0.1, y: 0.1, width: 0.8, height: 0.8 }
    doc.mount.overlapMm = 2
  })
  await editor.saveProject()
  expect(editor.document.color.untaggedPolicy).toBe('assume-srgb')
  api.fineArt.importImage.mockResolvedValueOnce({ photos: [{ ...source, id: 'replacement', exif: { camera: 'Scanner EXIF must not become manual camera' } }], errors: [] })
  editor.requestImport(['/input/new-work.tiff'])
  await settle()
  expect(api.fineArt.importImage).toHaveBeenLastCalledWith(['/input/new-work.tiff'], 'reject')
  expect(editor.document.frame.widthMm).toBe(7)
  expect(editor.document.caption.fontSizePt).toBe(10)
  expect(editor.document.output.dpi).toBe(150)
  expect(editor.document.metadata).toEqual(defaultFineArtDocument().metadata)
  expect(editor.document.crop.rotation).toBe(0)
  expect(editor.document.crop.rect).toEqual({ x: 0, y: 0, width: 1, height: 1 })
  expect(editor.document.mount.overlapMm).toBe(0)
  expect(editor.projectPath).toBe('')
  expect(editor.dirty).toBe(true)
})

it('prevents closing only when a loaded document has unsaved changes', async () => {
  const { editor } = setup()
  const empty = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(empty)
  expect(empty.defaultPrevented).toBe(false)
  editor.requestImport()
  await settle()
  const dirty = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(dirty)
  expect(dirty.defaultPrevented).toBe(true)
  await editor.saveProject()
  const saved = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(saved)
  expect(saved.defaultPrevented).toBe(false)
})
