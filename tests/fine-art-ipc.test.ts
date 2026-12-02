import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { registerFineArtHandlers } from '../src/main/ipc/fine-art'
import { defaultFineArtDocument } from '../src/shared/fine-art'

const hooks = vi.hoisted(() => ({
  saveDialog: null as null | (() => Promise<{ canceled: boolean, filePath?: string }>),
  beforeHash: null as null | ((file: string) => Promise<void>),
  beforePublish: null as null | (() => Promise<void>),
}))
vi.mock('electron', () => ({
  dialog: {
    showSaveDialog: async () => hooks.saveDialog!(),
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  },
}))
vi.mock('../src/main/services/fine-art-projects', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/services/fine-art-projects')>()
  return {
    ...actual,
    fileSha256: async (file: string) => {
      await hooks.beforeHash?.(file)
      return actual.fileSha256(file)
    },
  }
})
vi.mock('../src/main/services/fine-art-export', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/services/fine-art-export')>()
  return {
    ...actual,
    publishFineArtFiles: async (...args: Parameters<typeof actual.publishFineArtFiles>) => {
      await hooks.beforePublish?.()
      return actual.publishFineArtFiles(...args)
    },
  }
})

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve))
let directory: string
let sourceFile: string
let destination: string
let sourceHash: string

beforeEach(async () => {
  hooks.beforeHash = null
  hooks.beforePublish = null
  directory = await mkdtemp(path.join(tmpdir(), 'poliframe-art-ipc-'))
  sourceFile = path.join(directory, 'source.png')
  destination = path.join(directory, 'output', 'work.tiff')
  await mkdir(path.dirname(destination))
  // Opaque synthetic input for the IPC integrity boundary; decoding is the worker's job.
  const bytes = 'Synthetic original image fixture: unchanged bytes.'
  await writeFile(sourceFile, bytes)
  sourceHash = createHash('sha256').update(bytes).digest('hex')
  hooks.saveDialog = async () => ({ canceled: false, filePath: destination })
})

afterEach(async () => {
  hooks.beforeHash = null
  hooks.beforePublish = null
  hooks.saveDialog = null
  await rm(directory, { recursive: true, force: true })
})

async function setup() {
  const handlers = new Map<string, (...args: any[]) => any>()
  const asset = {
    id: 'source-photo',
    path: sourceFile,
    name: 'source.png',
    width: 600,
    height: 400,
    exif: {},
    thumbnail: '',
    color: { depth: 'ushort', tagged: true, sourceSha256: sourceHash, sourceBytes: 49, profileSha256: 'profile', assumedSrgb: false },
  }
  const request = vi.fn(async (_type: string, payload: any) => {
    await writeFile(payload.destination, 'complete new raster')
    return { manifest: { source: { sourceSha256: sourceHash }, settings: payload.document } }
  })
  const cancelExport = vi.fn(async () => {})
  const lifecycle = registerFineArtHandlers((name, handler) => handlers.set(name, handler), {
    getWindow: () => ({}) as any,
    assets: { all: () => [asset] } as any,
    jobs: { request, cancelExport } as any,
    resources: directory,
    scratchRoot: path.join(directory, 'scratch'),
  })
  return { call: (name: string, ...args: any[]) => handlers.get(`fine-art:${name}`)!(...args), request, cancelExport, lifecycle }
}

async function assertNoOutput() {
  assert.deepEqual(await readdir(path.dirname(destination)), [])
}

describe('fine-art IPC export lifecycle', () => {
  it('cancellation while the save dialog is open prevents any render or publish', async () => {
    const state = await setup()
    const selected = deferred<{ canceled: boolean, filePath: string }>()
    hooks.saveDialog = () => selected.promise
    const exporting = state.call('export', defaultFineArtDocument(), 'source-photo')
    await state.call('cancel')
    selected.resolve({ canceled: false, filePath: destination })
    assert.deepEqual(await exporting, { status: 'cancelled' })
    assert.equal(state.request.mock.calls.length, 0)
    await assertNoOutput()
  })

  it('cancellation while source integrity is checked prevents a plan from being published', async () => {
    const state = await setup()
    const entered = deferred()
    const release = deferred()
    hooks.beforeHash = async (file) => {
      if (file === sourceFile) {
        entered.resolve()
        await release.promise
      }
    }
    const doc = defaultFineArtDocument()
    doc.output.purpose = 'plan'
    hooks.saveDialog = async () => ({ canceled: false, filePath: path.join(path.dirname(destination), 'work.plan.json') })
    const exporting = state.call('export', doc, 'source-photo')
    await entered.promise
    await state.call('cancel')
    release.resolve()
    assert.deepEqual(await exporting, { status: 'cancelled' })
    assert.equal(state.request.mock.calls.length, 0)
    await assertNoOutput()
  })

  it('a worker completing after cancellation cannot publish its staged image', async () => {
    const state = await setup()
    const entered = deferred()
    const finished = deferred<{ manifest: Record<string, unknown> }>()
    let staged = ''
    state.request.mockImplementation(async (_type, payload) => {
      staged = payload.destination
      await writeFile(staged, 'completed raster after cancellation')
      entered.resolve()
      return finished.promise as any
    })
    const exporting = state.call('export', defaultFineArtDocument(), 'source-photo')
    await entered.promise
    await state.call('cancel')
    finished.resolve({ manifest: {} })
    assert.deepEqual(await exporting, { status: 'cancelled' })
    await assertNoOutput()
    await assert.rejects(access(staged))
    assert.equal(state.cancelExport.mock.calls.length, 1)
  })

  it('rejects a changed source before dispatch and cannot overwrite the original', async () => {
    const state = await setup()
    await writeFile(sourceFile, 'different source bytes')
    await assert.rejects(state.call('export', defaultFineArtDocument(), 'source-photo'), /原图自导入后发生变化/)
    assert.equal(state.request.mock.calls.length, 0)
    await assertNoOutput()

    const doc = defaultFineArtDocument()
    doc.output.format = 'png'
    hooks.saveDialog = async () => ({ canceled: false, filePath: sourceFile })
    await assert.rejects(state.call('export', doc, 'source-photo'), /不能覆盖原始照片/)
    assert.equal(await readFile(sourceFile, 'utf8'), 'different source bytes')
  })

  it('retains the previous export when the worker reports a source mutation during rendering', async () => {
    const state = await setup()
    await writeFile(destination, 'previous good image')
    await writeFile(`${destination}.render.json`, 'previous good record')
    state.request.mockImplementation(async (_type, payload) => {
      await writeFile(payload.destination, 'discard this incomplete generation')
      throw new Error('导出过程中原图发生变化，已放弃该输出。')
    })
    await assert.rejects(state.call('export', defaultFineArtDocument(), 'source-photo'), /原图发生变化/)
    assert.equal(await readFile(destination, 'utf8'), 'previous good image')
    assert.equal(await readFile(`${destination}.render.json`, 'utf8'), 'previous good record')
    assert.equal((await readdir(path.dirname(destination))).length, 2)
  })

  it('rejects a misleading extension and completes an extensionless name with the actual format', async () => {
    const state = await setup()
    const misleading = path.join(path.dirname(destination), 'image.jpg')
    hooks.saveDialog = async () => ({ canceled: false, filePath: misleading })
    await assert.rejects(state.call('export', defaultFineArtDocument(), 'source-photo'), /文件扩展名/)
    assert.equal(state.request.mock.calls.length, 0)
    await assert.rejects(access(misleading))
    hooks.saveDialog = async () => ({ canceled: false, filePath: path.join(path.dirname(destination), 'image') })
    const result = await state.call('export', defaultFineArtDocument(), 'source-photo')
    assert.equal(result.status, 'saved')
    assert.ok(result.path.endsWith('.tiff'))
    assert.equal(await readFile(result.path, 'utf8'), 'complete new raster')
    const record = JSON.parse(await readFile(result.manifestPath, 'utf8'))
    assert.equal(record.outputFileName, path.basename(result.path))
    assert.equal(record.outputFileSha256, createHash('sha256').update('complete new raster').digest('hex'))
    await assert.rejects(access(misleading))
  })

  it('rejects user cancellation after the publication commit point and completes the pair', async () => {
    const state = await setup()
    const entered = deferred()
    const release = deferred()
    hooks.beforePublish = async () => {
      entered.resolve()
      await release.promise
    }
    const exporting = state.call('export', defaultFineArtDocument(), 'source-photo')
    await entered.promise
    try {
      await assert.rejects(state.call('cancel'), /取消|提交|完成/)
    }
    finally {
      release.resolve()
    }
    assert.equal((await exporting).status, 'saved')
    assert.equal(await readFile(destination, 'utf8'), 'complete new raster')
    assert.ok(await readFile(`${destination}.render.json`, 'utf8'))
  })

  it('shutdown waits for a publication already past its commit point', async () => {
    const state = await setup()
    const entered = deferred()
    const release = deferred()
    hooks.beforePublish = async () => {
      entered.resolve()
      await release.promise
    }
    const exporting = state.call('export', defaultFineArtDocument(), 'source-photo')
    await entered.promise
    let shutdownSettled = false
    const shutdown = state.lifecycle.invalidateExports().then(() => {
      shutdownSettled = true
    })
    try {
      await flush()
      assert.equal(shutdownSettled, false)
    }
    finally {
      release.resolve()
    }
    assert.equal((await exporting).status, 'saved')
    await shutdown
    assert.equal(shutdownSettled, true)
    assert.equal(await readFile(destination, 'utf8'), 'complete new raster')
  })
})
