import type { Photo } from '../../shared/contracts'
import type { FineArtDocument } from '../../shared/fine-art'
import type { FineArtPreview } from '../../shared/fine-art-api'
import { computed, onUnmounted, reactive, ref, watch } from 'vue'
import { calculateFineArtLayout, defaultFineArtDocument, resetFineArtCrop, validateFineArtDocument } from '../../shared/fine-art'

type PendingAction = 'import' | 'open'
type Operation = 'import' | 'open' | 'save' | 'export' | null

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function fingerprint(value: FineArtDocument): string {
  return JSON.stringify({ ...value, revision: 0 })
}

/** One editable document, bounded undo history, and a serialized native preview queue. */
export function useFineArtEditor() {
  const api = window.poliframe
  const document = ref(defaultFineArtDocument())
  const photo = ref<Photo | null>(null)
  // A fresh explicit choice for each import, never inherited from a saved image's policy.
  const importPolicy = ref<FineArtDocument['color']['untaggedPolicy']>('reject')
  const preview = ref<FineArtPreview | null>(null)
  const previewRevision = ref(-1)
  const previewSize = ref(1024)
  const previewQuality = ref<'interactive' | 'reference'>('interactive')
  const interacting = ref(false)
  const rendering = ref(false)
  const operation = ref<Operation>(null)
  const error = ref('')
  const previewError = ref('')
  const notice = ref('')
  const projectPath = ref('')
  const exportPath = ref('')
  const savedFingerprint = ref('')
  const history = ref<FineArtDocument[]>([])
  const future = ref<FineArtDocument[]>([])
  const pendingAction = ref<PendingAction | null>(null)
  const cancelling = ref(false)
  let pendingImportPaths: string[] | undefined
  let gestureStart: FineArtDocument | null = null
  let lastEdit = { key: '', time: 0 }
  let disposed = false
  let previewTimer: ReturnType<typeof setTimeout> | undefined
  let previewSequence = 0
  let previewRunning = false
  let nextPreview: { doc: FineArtDocument, photoId: string, sequence: number, maxSize: number, quality: 'interactive' | 'reference' } | null = null

  const dirty = computed(() => !!photo.value && fingerprint(document.value) !== savedFingerprint.value)
  const busy = computed(() => operation.value !== null)
  const canUndo = computed(() => history.value.length > 0 && !busy.value)
  const canRedo = computed(() => future.value.length > 0 && !busy.value)
  const previewCurrent = computed(() => !!preview.value && previewRevision.value === document.value.revision
    && (!preview.value.quality || preview.value.quality === previewQuality.value) && !previewError.value)
  const geometry = computed(() => {
    if (!photo.value)
      return { layout: null, error: '' }
    try {
      return { layout: calculateFineArtLayout(document.value, photo.value), error: '' }
    }
    catch (cause) {
      return { layout: null, error: cause instanceof Error ? cause.message : String(cause) }
    }
  })
  const warnings = computed(() => [...new Set([
    ...(geometry.value.layout?.warnings ?? []),
    ...(previewCurrent.value ? preview.value?.warnings ?? [] : []),
  ])])

  function fail(cause: unknown) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  }

  function pushHistory(value: FineArtDocument) {
    history.value.push(clone(value))
    if (history.value.length > 80)
      history.value.shift()
  }

  function update(change: (draft: FineArtDocument) => void, key = '') {
    const before = clone(document.value)
    const draft = clone(before)
    change(draft)
    if (fingerprint(before) === fingerprint(draft))
      return
    const now = Date.now()
    if (!gestureStart && (!key || key !== lastEdit.key || now - lastEdit.time > 750))
      pushHistory(before)
    draft.revision = before.revision + 1
    document.value = draft
    future.value = []
    lastEdit = { key, time: now }
    error.value = ''
    notice.value = ''
  }

  function beginInteraction() {
    gestureStart ??= clone(document.value)
    interacting.value = true
    previewSequence++
    if (previewTimer)
      clearTimeout(previewTimer)
    nextPreview = null
  }

  function endInteraction() {
    const ended = !!gestureStart
    if (gestureStart && fingerprint(gestureStart) !== fingerprint(document.value))
      pushHistory(gestureStart)
    gestureStart = null
    interacting.value = false
    lastEdit = { key: '', time: 0 }
    if (ended)
      queuePreview(true)
  }

  function undo() {
    if (!canUndo.value)
      return
    endInteraction()
    const previous = history.value.pop()
    if (!previous)
      return
    future.value.push(clone(document.value))
    document.value = { ...clone(previous), revision: document.value.revision + 1 }
    lastEdit = { key: '', time: 0 }
  }

  function redo() {
    if (!canRedo.value)
      return
    const next = future.value.pop()
    if (!next)
      return
    pushHistory(document.value)
    document.value = { ...clone(next), revision: document.value.revision + 1 }
    lastEdit = { key: '', time: 0 }
  }

  async function drainPreviews() {
    if (previewRunning || disposed)
      return
    previewRunning = true
    rendering.value = true
    try {
      while (nextPreview) {
        if (disposed)
          break
        const job = nextPreview
        nextPreview = null
        try {
          const result = await api.fineArt.preview(job.doc, job.photoId, job.maxSize, job.quality)
          if (!disposed && job.sequence === previewSequence && photo.value?.id === job.photoId) {
            preview.value = result
            previewRevision.value = job.doc.revision
            previewError.value = ''
          }
        }
        catch (cause) {
          if (!disposed && job.sequence === previewSequence) {
            previewError.value = cause instanceof Error ? cause.message : String(cause)
          }
        }
      }
    }
    finally {
      previewRunning = false
      if (!disposed)
        rendering.value = false
    }
  }

  function queuePreview(immediate = false) {
    previewSequence++
    if (previewTimer)
      clearTimeout(previewTimer)
    nextPreview = null
    if (!photo.value || disposed || gestureStart)
      return
    const sequence = previewSequence
    const snapshot = clone(document.value)
    const photoId = photo.value.id
    previewError.value = ''
    previewTimer = setTimeout(() => {
      nextPreview = { doc: snapshot, photoId, sequence, maxSize: previewSize.value, quality: previewQuality.value }
      void drainPreviews()
    }, immediate ? 0 : 160)
  }

  watch([document, photo, previewQuality], () => queuePreview())

  function setPreviewSize(value: number) {
    if (!Number.isFinite(value) || value <= 0)
      return
    const next = Math.min(1600, Math.max(320, Math.ceil(value / 128) * 128))
    if (next !== previewSize.value) {
      previewSize.value = next
      queuePreview()
    }
  }

  async function release(ids: string[]) {
    if (!ids.length)
      return
    try {
      await api.releaseImages(ids)
    }
    catch {
      // Import/export errors remain visible; releasing an obsolete in-memory handle is best effort.
    }
  }

  function adopt(next: FineArtDocument, nextPhoto: Photo, path = '') {
    const previousId = photo.value?.id
    previewSequence++
    nextPreview = null
    preview.value = null
    previewRevision.value = -1
    previewError.value = ''
    history.value = []
    future.value = []
    gestureStart = null
    interacting.value = false
    lastEdit = { key: '', time: 0 }
    document.value = clone(next)
    photo.value = nextPhoto
    importPolicy.value = 'reject'
    projectPath.value = path
    exportPath.value = ''
    savedFingerprint.value = path ? fingerprint(next) : ''
    if (previousId && previousId !== nextPhoto.id)
      void release([previousId])
  }

  async function importPhoto(paths?: string[]) {
    if (busy.value)
      return
    operation.value = 'import'
    error.value = ''
    notice.value = ''
    try {
      const policy = importPolicy.value
      const result = await api.fineArt.importImage(paths, policy)
      const selected = result.photos[0]
      await release(result.photos.slice(1).map(item => item.id))
      if (selected) {
        const replacing = !!photo.value
        const defaults = defaultFineArtDocument()
        const next = replacing ? resetFineArtCrop(clone(document.value)) : defaults
        next.revision = 0
        next.metadata = defaults.metadata
        next.color.untaggedPolicy = policy
        next.crop.orientation = selected.width >= selected.height ? 'landscape' : 'portrait'
        if (!replacing && selected.width < selected.height) {
          next.page.widthMm = 300
          next.page.heightMm = 400
        }
        adopt(next, selected)
        if (replacing)
          notice.value = '已沿用当前装裱与输出设置；裁切和搭接已复位，摄影信息已清空。'
        else if (result.photos.length > 1)
          notice.value = '已打开第一张照片；此工作台一次编辑一张作品。'
      }
      if (result.errors.length)
        error.value = result.errors.join('\n')
    }
    catch (cause) {
      fail(cause)
    }
    finally {
      importPolicy.value = 'reject'
      operation.value = null
    }
  }

  async function openProject() {
    if (busy.value)
      return
    operation.value = 'open'
    error.value = ''
    notice.value = ''
    try {
      const result = await api.fineArt.openProject()
      if (result.document && result.photo) {
        adopt(validateFineArtDocument(result.document), result.photo, result.path ?? '')
        notice.value = '工程已打开。'
      }
    }
    catch (cause) {
      fail(cause)
    }
    finally {
      operation.value = null
    }
  }

  async function saveProject(): Promise<boolean> {
    if (!photo.value || busy.value)
      return false
    operation.value = 'save'
    error.value = ''
    const snapshot = clone(document.value)
    const sourceId = photo.value.id
    try {
      validateFineArtDocument(snapshot)
      const result = await api.fineArt.saveProject(snapshot, sourceId)
      if (result.status === 'saved') {
        if (photo.value?.id === sourceId) {
          projectPath.value = result.path ?? projectPath.value
          savedFingerprint.value = fingerprint(snapshot)
        }
        notice.value = '工程已保存，原始照片未被修改。'
        return true
      }
      return false
    }
    catch (cause) {
      fail(cause)
      return false
    }
    finally {
      operation.value = null
    }
  }

  function requestImport(paths?: string[]) {
    if (busy.value)
      return
    if (dirty.value) {
      pendingImportPaths = paths
      pendingAction.value = 'import'
    }
    else {
      void importPhoto(paths)
    }
  }

  function requestOpen() {
    if (busy.value)
      return
    if (dirty.value)
      pendingAction.value = 'open'
    else void openProject()
  }

  async function continuePending(save: boolean) {
    const action = pendingAction.value
    if (!action || busy.value)
      return
    if (save && !await saveProject())
      return
    pendingAction.value = null
    if (action === 'import') {
      const paths = pendingImportPaths
      pendingImportPaths = undefined
      await importPhoto(paths)
    }
    else {
      await openProject()
    }
  }

  function cancelPending() {
    if (pendingAction.value === 'import')
      importPolicy.value = 'reject'
    pendingAction.value = null
    pendingImportPaths = undefined
  }

  function drop(event: DragEvent) {
    event.preventDefault()
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (!files.length)
      return
    try {
      const paths = files.map(file => api.droppedFilePath(file)).filter(Boolean)
      if (paths.length)
        requestImport(paths)
      else error.value = '无法读取拖入文件的本地路径，请使用“导入照片”。'
    }
    catch (cause) {
      fail(cause)
    }
  }

  async function exportImage() {
    if (!photo.value || busy.value || geometry.value.error)
      return
    operation.value = 'export'
    error.value = ''
    notice.value = ''
    cancelling.value = false
    try {
      const result = await api.fineArt.export(clone(document.value), photo.value.id)
      if (result.status === 'saved') {
        exportPath.value = result.path ?? ''
        notice.value = '导出完成。'
      }
      else {
        notice.value = '已取消导出。'
      }
    }
    catch (cause) {
      fail(cause)
    }
    finally {
      operation.value = null
      cancelling.value = false
    }
  }

  async function cancelExport() {
    if (operation.value !== 'export' || cancelling.value)
      return
    cancelling.value = true
    try {
      await api.fineArt.cancelExport()
    }
    catch (cause) {
      fail(cause)
      cancelling.value = false
    }
  }

  async function reveal(path: string) {
    if (!path)
      return
    try {
      await api.revealFile(path)
    }
    catch (cause) {
      fail(cause)
    }
  }

  function beforeUnload(event: BeforeUnloadEvent) {
    if (dirty.value) {
      event.preventDefault()
      event.returnValue = ''
    }
  }
  window.addEventListener('beforeunload', beforeUnload)

  onUnmounted(() => {
    disposed = true
    previewSequence++
    nextPreview = null
    if (previewTimer)
      clearTimeout(previewTimer)
    if (photo.value)
      void release([photo.value.id])
    window.removeEventListener('beforeunload', beforeUnload)
  })

  return reactive({
    document,
    photo,
    importPolicy,
    preview,
    previewQuality,
    interacting,
    previewRevision,
    rendering,
    operation,
    busy,
    error,
    previewError,
    notice,
    projectPath,
    exportPath,
    dirty,
    canUndo,
    canRedo,
    previewCurrent,
    geometry,
    warnings,
    pendingAction,
    cancelling,
    update,
    beginInteraction,
    endInteraction,
    undo,
    redo,
    requestImport,
    requestOpen,
    saveProject,
    exportImage,
    cancelExport,
    reveal,
    drop,
    continuePending,
    cancelPending,
    fail,
    setPreviewSize,
    refreshPreview: () => queuePreview(true),
  })
}
