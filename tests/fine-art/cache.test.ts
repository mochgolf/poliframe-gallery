import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { acquireFineArtCache, cleanupFineArtCacheOwner } from '../../src/main/imaging/fine-art-cache'

let directory: string
const keyA = 'a'.repeat(64)
const keyB = 'b'.repeat(64)
const keyC = 'c'.repeat(64)
function artifacts(size = 64, content = 'a') {
  return vi.fn(async (target: string) => {
    await writeFile(join(target, 'source.float'), content.repeat(size))
    return { data: { width: 11648, label: content }, files: ['source.float'] }
  })
}
const exists = (path: string) => lstat(path).then(() => true).catch(() => false)
async function entryBytes(path: string) {
  return (await Promise.all(['source.float', '.fine-art-cache-owner.json', '.fine-art-cache-manifest.json'].map(name => stat(join(path, name))))).reduce((sum, info) => sum + info.size, 0)
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'fine-art-cache-test-'))
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

it('reuses immutable artifacts and copies metadata independently for each lease', async () => {
  const build = artifacts()
  const first = await acquireFineArtCache(directory, keyA, build)
  expect(first.hit).toBe(false)
  first.data.label = 'caller mutation'
  await first.release()
  await first.release()
  const second = await acquireFineArtCache(directory, keyA, build)
  expect(second.hit).toBe(true)
  expect(second.data).toEqual({ width: 11648, label: 'a' })
  expect(second.directory).toBe(first.directory)
  expect(build).toHaveBeenCalledTimes(1)
  expect(await readFile(join(second.directory, 'source.float'), 'utf8')).toBe('a'.repeat(64))
  await second.release()
  expect((await readdir(second.directory)).filter(name => name.startsWith('lease-'))).toEqual([])
})

it('coalesces simultaneous requests while retaining independent active leases', async () => {
  let ready!: () => void
  let finish!: () => void
  const started = new Promise<void>((resolve) => {
    ready = resolve
  })
  const completion = new Promise<void>((resolve) => {
    finish = resolve
  })
  const build = vi.fn(async (target: string) => {
    ready()
    await completion
    return artifacts()(target)
  })
  const firstPromise = acquireFineArtCache(directory, keyA, build)
  const secondPromise = acquireFineArtCache(directory, keyA, build)
  await started
  finish()
  const [first, second] = await Promise.all([firstPromise, secondPromise])
  expect(build).toHaveBeenCalledTimes(1)
  expect(first.directory).toBe(second.directory)
  expect((await readdir(first.directory)).filter(name => name.startsWith('lease-'))).toHaveLength(2)
  await first.release()
  expect((await readdir(first.directory)).filter(name => name.startsWith('lease-'))).toHaveLength(1)
  await second.release()
})

it('never publishes a partial build and leaves unrelated files untouched', async () => {
  await writeFile(join(directory, 'keep.txt'), 'unrelated')
  await expect(acquireFineArtCache(directory, keyA, async (target) => {
    await writeFile(join(target, 'incomplete.float'), 'partial')
    throw new Error('conversion interrupted')
  })).rejects.toThrow('conversion interrupted')
  expect(await readdir(directory)).toEqual(['keep.txt'])
})

it('detects changed bytes even when the artifact length and old mtime are restored', async () => {
  const build = artifacts()
  const first = await acquireFineArtCache(directory, keyA, build)
  const path = join(first.directory, 'source.float')
  const before = await stat(path)
  await first.release()
  await writeFile(path, 'b'.repeat(64))
  await utimes(path, before.atime, before.mtime)
  const rebuilt = await acquireFineArtCache(directory, keyA, build)
  expect(rebuilt.hit).toBe(false)
  expect(build).toHaveBeenCalledTimes(2)
  expect(await readFile(path, 'utf8')).toBe('a'.repeat(64))
  await rebuilt.release()
})

it('does not delete a corrupt entry while another native reader still holds its lease', async () => {
  const build = artifacts()
  const first = await acquireFineArtCache(directory, keyA, build)
  await writeFile(join(first.directory, 'source.float'), 'corrupt')
  await expect(acquireFineArtCache(directory, keyA, build)).rejects.toThrow(/still in use/)
  expect(await exists(first.directory)).toBe(true)
  await first.release()
  const rebuilt = await acquireFineArtCache(directory, keyA, build)
  expect(rebuilt.hit).toBe(false)
  await rebuilt.release()
})

it('evicts least recently used idle entries and keeps an older leased entry', async () => {
  const first = await acquireFineArtCache(directory, keyA, artifacts(1000))
  const budget = (await entryBytes(first.directory)) * 2 + 128
  const second = await acquireFineArtCache(directory, keyB, artifacts(1000, 'b'), { budgetBytes: budget })
  await second.release()
  const third = await acquireFineArtCache(directory, keyC, artifacts(1000, 'c'), { budgetBytes: budget })
  expect(await exists(first.directory)).toBe(true)
  expect(await exists(second.directory)).toBe(false)
  expect(await readFile(join(first.directory, 'source.float'), 'utf8')).toBe('a'.repeat(1000))
  await Promise.all([first.release(), third.release()])
})

it('uses access time to evict an older released entry after a later cache hit', async () => {
  const first = await acquireFineArtCache(directory, keyA, artifacts(1000))
  const budget = (await entryBytes(first.directory)) * 2 + 128
  await first.release()
  const second = await acquireFineArtCache(directory, keyB, artifacts(1000, 'b'), { budgetBytes: budget })
  await second.release()
  await utimes(join(first.directory, '.fine-art-cache-access'), new Date(1000), new Date(1000))
  await utimes(join(second.directory, '.fine-art-cache-access'), new Date(2000), new Date(2000))
  const touched = await acquireFineArtCache(directory, keyA, artifacts(), { budgetBytes: budget })
  await touched.release()
  const third = await acquireFineArtCache(directory, keyC, artifacts(1000, 'c'), { budgetBytes: budget })
  expect(await exists(first.directory)).toBe(true)
  expect(await exists(second.directory)).toBe(false)
  await third.release()
})

it('fails within the budget when all resident entries are leased, without publishing another', async () => {
  const first = await acquireFineArtCache(directory, keyA, artifacts(1000))
  const budget = await entryBytes(first.directory) + 64
  await expect(acquireFineArtCache(directory, keyB, artifacts(1000), { budgetBytes: budget })).rejects.toThrow(/active previews/)
  expect(await exists(join(directory, `entry-${keyB}`))).toBe(false)
  expect((await readdir(directory)).some(name => name.startsWith('work-'))).toBe(false)
  await first.release()
})

it('rejects entries larger than the disk budget before publishing them', async () => {
  await expect(acquireFineArtCache(directory, keyA, artifacts(1000), { budgetBytes: 500 })).rejects.toThrow(/budget/)
  expect(await readdir(directory)).toEqual([])
})

it('bounds manifest parsing and rebuilds corrupt metadata', async () => {
  const build = artifacts()
  const first = await acquireFineArtCache(directory, keyA, build)
  await first.release()
  await writeFile(join(first.directory, '.fine-art-cache-manifest.json'), 'x'.repeat(1024 ** 2 + 1))
  const next = await acquireFineArtCache(directory, keyA, build)
  expect(next.hit).toBe(false)
  expect(build).toHaveBeenCalledTimes(2)
  await next.release()
})

it('rejects traversal, unlisted artifacts and invalid keys', async () => {
  await expect(acquireFineArtCache(directory, '../source', artifacts())).rejects.toThrow(/key/)
  await expect(acquireFineArtCache(directory, keyA, async target => ({ ...(await artifacts()(target)), files: ['../source.float'] }))).rejects.toThrow(/relative paths/)
  await expect(acquireFineArtCache(directory, keyA, async (target) => {
    await writeFile(join(target, 'leftover.float'), 'unlisted')
    return artifacts()(target)
  })).rejects.toThrow(/unlisted/)
  expect(await readdir(directory)).toEqual([])
})

it('rejects symbolic-link artifacts without reading or removing their target', async ({ skip }) => {
  const outside = join(directory, 'source-original')
  await writeFile(outside, 'private original')
  const probe = join(directory, 'probe-link')
  try {
    await symlink(outside, probe)
  }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      skip()
      return
    }
    throw error
  }
  await rm(probe)
  await expect(acquireFineArtCache(directory, keyA, async (target) => {
    await symlink(outside, join(target, 'source.float'))
    return { data: null, files: ['source.float'] }
  })).rejects.toThrow(/symbolic links/)
  expect(await readFile(outside, 'utf8')).toBe('private original')
})

it('refuses an unowned entry directory instead of replacing its contents', async () => {
  const occupied = join(directory, `entry-${keyA}`)
  await mkdir(occupied)
  await writeFile(join(occupied, 'keep'), 'unrelated')
  await expect(acquireFineArtCache(directory, keyA, artifacts())).rejects.toThrow(/unowned/)
  expect(await readFile(join(occupied, 'keep'), 'utf8')).toBe('unrelated')
})

it('reclaims an owned dead-process partial build on cache initialization', async () => {
  const deadPid = 99_999_999
  expect(() => process.kill(deadPid, 0)).toThrow()
  const abandoned = join(directory, `work-${deadPid}-0-${randomUUID()}`)
  await mkdir(abandoned)
  await writeFile(join(abandoned, '.fine-art-cache-owner.json'), JSON.stringify({ format: 'poliframe-fine-art-cache', version: 1, key: keyA }))
  await writeFile(join(abandoned, 'incomplete.float'), 'incomplete')
  const next = await acquireFineArtCache(directory, keyA, artifacts())
  expect(await exists(abandoned)).toBe(false)
  await next.release()
})

it('reclaims terminated worker-thread leases and unfinished builds while the main PID remains alive', async () => {
  for (const mode of ['lease', 'building']) {
    const root = join(directory, mode)
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const { writeFile } = require('node:fs/promises');
      const { join } = require('node:path');
      setInterval(() => {}, 1000);
      (async () => {
        const { acquireFineArtCache } = await import(workerData.module);
        const result = await acquireFineArtCache(workerData.root, workerData.key, async directory => {
          await writeFile(join(directory, 'source.float'), 'a'.repeat(1000));
          if (workerData.mode === 'building') {
            parentPort.postMessage({ directory, phase: 'building' });
            await new Promise(() => {});
          }
          return { data: { width: 11648, label: 'a' }, files: ['source.float'] };
        });
        parentPort.postMessage({ directory: result.directory, phase: 'leased' });
      })().catch(error => parentPort.postMessage({ error: error.message }));
    `, {
      eval: true,
      workerData: {
        module: pathToFileURL(resolve('src/main/imaging/fine-art-cache.ts')).href,
        root,
        key: keyA,
        mode,
      },
    })
    const threadId = worker.threadId
    try {
      const message = await new Promise<{ directory: string, phase: string, error?: string }>((resolve, reject) => {
        worker.once('message', resolve)
        worker.once('error', reject)
      })
      expect(message.error).toBeUndefined()
      expect(message.phase).toBe(mode === 'lease' ? 'leased' : 'building')
      expect(() => process.kill(process.pid, 0)).not.toThrow()
      await worker.terminate()
      await cleanupFineArtCacheOwner(root, { pid: process.pid, threadId })
      if (mode === 'building') {
        expect(await exists(message.directory)).toBe(false)
      }
      else {
        expect(await exists(message.directory)).toBe(true)
        expect((await readdir(message.directory)).filter(name => name.startsWith('lease-'))).toEqual([])
        const budget = await entryBytes(message.directory) + 64
        const next = await acquireFineArtCache(root, keyB, artifacts(1000), { budgetBytes: budget })
        expect(await exists(message.directory)).toBe(false)
        await next.release()
      }
    }
    finally { await worker.terminate() }
  }
})

it('clears only the stopped worker metadata lock before acquiring a new cache lock', async () => {
  const stopped = 987_654
  const lock = join(directory, '.fine-art-cache-lock')
  await mkdir(lock)
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, threadId: stopped, token: 'dead-worker' }))
  await cleanupFineArtCacheOwner(directory, { pid: process.pid, threadId: stopped })
  expect(await exists(lock)).toBe(false)
  const next = await acquireFineArtCache(directory, keyA, artifacts())
  await next.release()
  await expect(cleanupFineArtCacheOwner(directory, { pid: process.pid + 1, threadId: stopped })).rejects.toThrow(/owning main process/)
})

it('reclaims empty and partial lease writes of an explicitly stopped worker without disturbing other owners', async () => {
  const stopped = 987_653
  const other = 987_652
  const current = await acquireFineArtCache(directory, keyA, artifacts())
  const empty = `lease-${process.pid}-${stopped}-${randomUUID()}.json`
  const partial = `lease-${process.pid}-${stopped}-${randomUUID()}.json`
  const unrelated = `lease-${process.pid}-${other}-${randomUUID()}.json`
  await writeFile(join(current.directory, empty), '')
  await writeFile(join(current.directory, partial), '{')
  await writeFile(join(current.directory, unrelated), '')
  await cleanupFineArtCacheOwner(directory, { pid: process.pid, threadId: stopped })
  expect(await exists(join(current.directory, empty))).toBe(false)
  expect(await exists(join(current.directory, partial))).toBe(false)
  expect(await exists(join(current.directory, unrelated))).toBe(true)
  expect((await readdir(current.directory)).filter(name => name.startsWith('lease-'))).toHaveLength(2)
  await current.release()
  await rm(join(current.directory, unrelated))
})

it('converges concurrent worker and main-thread builds without replacing an active published entry', async () => {
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { writeFile } = require('node:fs/promises');
    const { join } = require('node:path');
    setInterval(() => {}, 1000);
    (async () => {
      const { acquireFineArtCache } = await import(workerData.module);
      const result = await acquireFineArtCache(workerData.root, workerData.key, async directory => {
        await writeFile(join(directory, 'source.float'), 'a'.repeat(1000));
        parentPort.postMessage({ phase: 'building' });
        await new Promise(resolve => parentPort.once('message', resolve));
        return { data: { width: 11648, label: 'a' }, files: ['source.float'] };
      });
      parentPort.postMessage({ directory: result.directory, hit: result.hit });
    })().catch(error => parentPort.postMessage({ error: error.message }));
  `, {
    eval: true,
    workerData: {
      module: pathToFileURL(resolve('src/main/imaging/fine-art-cache.ts')).href,
      root: directory,
      key: keyA,
    },
  })
  const threadId = worker.threadId
  let main: Awaited<ReturnType<typeof acquireFineArtCache>> | undefined
  try {
    const ready = await new Promise<{ phase?: string, error?: string }>((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
    })
    expect(ready.error).toBeUndefined()
    expect(ready.phase).toBe('building')
    main = await acquireFineArtCache(directory, keyA, artifacts(1000))
    expect(main.hit).toBe(false)
    const completed = new Promise<{ directory: string, hit: boolean, error?: string }>((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('error', reject)
    })
    worker.postMessage('complete')
    const result = await completed
    expect(result.error).toBeUndefined()
    expect(result.hit).toBe(true)
    expect(result.directory).toBe(main.directory)
    expect((await readdir(main.directory)).filter(name => name.startsWith('lease-'))).toHaveLength(2)
    await worker.terminate()
    await cleanupFineArtCacheOwner(directory, { pid: process.pid, threadId })
    expect((await readdir(main.directory)).filter(name => name.startsWith('lease-'))).toHaveLength(1)
    expect((await readdir(directory)).filter(name => name.startsWith('work-'))).toHaveLength(0)
    const budget = await entryBytes(main.directory) + 64
    await expect(acquireFineArtCache(directory, keyB, artifacts(1000), { budgetBytes: budget })).rejects.toThrow(/active previews/)
  }
  finally {
    await worker.terminate()
    await cleanupFineArtCacheOwner(directory, { pid: process.pid, threadId })
    await main?.release()
  }
})
