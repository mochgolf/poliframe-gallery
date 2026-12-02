import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, rm, statfs, utimes, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { threadId as cacheThreadId, isMainThread } from 'node:worker_threads'

const VERSION = 1
const DEFAULT_BUDGET = 4 * 1024 ** 3
const MAX_MANIFEST = 1024 ** 2
const MAX_FILES = 2048
const OWNER = '.fine-art-cache-owner.json'
const MANIFEST = '.fine-art-cache-manifest.json'
const ACCESS = '.fine-art-cache-access'
const KEY = /^[a-f0-9]{64}$/
const ENTRY = /^entry-([a-f0-9]{64})$/
const WORK = /^work-(\d+)-(\d+)-[a-f0-9-]{36}$/
const LEASE = /^lease-(\d+)-(\d+)-[a-f0-9-]{36}\.json$/

interface CacheFile {
  path: string
  size: number
  mtimeMs: number
  sha256: string
}
interface Manifest<T> {
  version: 1
  key: string
  data: T
  files: CacheFile[]
}
interface CacheRecord<T> {
  directory: string
  data: T
  bytes: number
  hit: boolean
  pin: string
}
interface Pending {
  waiters: number
  promise: Promise<CacheRecord<unknown>>
}

const pending = new Map<string, Pending>()
const validated = new Map<string, string>()
const rootQueues = new Map<string, Promise<unknown>>()
const initialized = new Set<string>()

function fail(message: string): never {
  throw new Error(`Fine Art preview cache: ${message}`)
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function relativeFile(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 512 || /[\\\0:]/.test(value)
    || value.split('/').some(part => !part || part === '.' || part === '..' || part.startsWith('.fine-art-cache-') || LEASE.test(part))) {
    fail('artifact paths must be safe relative paths')
  }
  return value
}

async function regularFile(directory: string, relative: string) {
  const parts = relativeFile(relative).split('/')
  let current = directory
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    const info = await lstat(current)
    if (info.isSymbolicLink() || (index === parts.length - 1 ? !info.isFile() : !info.isDirectory()))
      fail('cache artifacts must be regular files, without symbolic links')
  }
  return lstat(current)
}

async function listedArtifacts(directory: string, expected: Set<string>, prefix = '', seen = { count: 0 }) {
  for (const name of await readdir(join(directory, prefix))) {
    if (!prefix && (name === OWNER || name === MANIFEST || name === ACCESS || LEASE.test(name)))
      continue
    const relative = prefix ? `${prefix}/${name}` : name
    if (++seen.count > MAX_FILES * 2 || relative.split('/').length > 16)
      fail('cache artifact tree exceeds its directory budget')
    const info = await lstat(join(directory, relative))
    if (info.isSymbolicLink())
      fail('cache artifacts must not contain symbolic links')
    if (info.isDirectory())
      await listedArtifacts(directory, expected, relative, seen)
    else if (!info.isFile() || !expected.has(relative))
      fail('build left an unlisted cache artifact')
  }
}

async function smallJson(path: string, maximum = MAX_MANIFEST): Promise<{ value: unknown, bytes: Buffer }> {
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink() || info.size > maximum)
    fail('invalid or oversized cache metadata')
  const file = await open(path, 'r')
  try {
    const actual = await file.stat()
    if (!actual.isFile() || actual.size !== info.size || actual.ino !== info.ino || actual.dev !== info.dev)
      fail('cache metadata changed while opening')
    const buffer = Buffer.alloc(Math.min(maximum + 1, actual.size + 1))
    let length = 0
    while (length < buffer.length) {
      const result = await file.read(buffer, length, buffer.length - length, length)
      if (!result.bytesRead)
        break
      length += result.bytesRead
    }
    if (length > maximum || length !== info.size)
      fail('cache metadata changed while reading')
    const bytes = buffer.subarray(0, length)
    return { value: JSON.parse(bytes.toString('utf8')), bytes }
  }
  finally { await file.close() }
}

function manifest<T>(value: unknown, key: string): Manifest<T> {
  if (!object(value) || value.version !== VERSION || value.key !== key || !Object.hasOwn(value, 'data')
    || !Array.isArray(value.files) || !value.files.length || value.files.length > MAX_FILES) {
    fail('invalid cache manifest')
  }
  const paths = new Set<string>()
  const files = value.files.map((item) => {
    if (!object(item) || !Number.isSafeInteger(item.size) || (item.size as number) < 0
      || typeof item.mtimeMs !== 'number' || !Number.isFinite(item.mtimeMs)
      || typeof item.sha256 !== 'string' || !KEY.test(item.sha256)) {
      fail('invalid cache artifact metadata')
    }
    const path = relativeFile(item.path)
    if (paths.has(path))
      fail('duplicate cache artifact path')
    paths.add(path)
    return { path, size: item.size as number, mtimeMs: item.mtimeMs, sha256: item.sha256 }
  })
  return { version: VERSION, key, data: value.data as T, files }
}

function identity(info: Awaited<ReturnType<typeof lstat>>) {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
}

async function fileHash(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path))
    hash.update(chunk)
  return hash.digest('hex')
}

async function owned(directory: string, key: string): Promise<boolean> {
  try {
    const info = await lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink())
      return false
    const { value } = await smallJson(join(directory, OWNER), 1024)
    return object(value) && value.format === 'poliframe-fine-art-cache' && value.version === VERSION && value.key === key
  }
  catch { return false }
}

function alive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0)
    return true
  try {
    process.kill(pid, 0)
    return true
  }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
}

function pause(milliseconds: number) {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

async function serialized<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const previous = rootQueues.get(root) ?? Promise.resolve()
  const work = previous.catch(() => {}).then(operation)
  rootQueues.set(root, work)
  try {
    return await work
  }
  finally {
    if (rootQueues.get(root) === work)
      rootQueues.delete(root)
  }
}

async function filesystemLocked<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const directory = join(root, '.fine-art-cache-lock')
  const token = randomUUID()
  const started = Date.now()
  for (;;) {
    try {
      await mkdir(directory)
      await writeFile(join(directory, 'owner.json'), JSON.stringify({ pid: process.pid, threadId: cacheThreadId, token }), { flag: 'wx' })
      break
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
        throw error
      const info = await lstat(directory).catch(() => null)
      if (!info)
        continue
      if (!info.isDirectory() || info.isSymbolicLink())
        fail('cache lock path is not a directory')
      const owner = await smallJson(join(directory, 'owner.json'), 1024).catch(() => null)
      const isDead = owner && object(owner.value) && typeof owner.value.pid === 'number' && !alive(owner.value.pid)
      if (isDead || (!owner && Date.now() - info.mtimeMs > 10_000)) {
        const stale = join(root, `stale-lock-${randomUUID()}`)
        await rename(directory, stale).then(() => rm(stale, { recursive: true, force: true })).catch(() => {})
        continue
      }
      if (Date.now() - started > 15_000)
        fail('another process is updating the cache; retry shortly')
      await pause(25)
    }
  }
  try {
    return await operation()
  }
  finally {
    const owner = await smallJson(join(directory, 'owner.json'), 1024).catch(() => null)
    if (owner && object(owner.value) && owner.value.token === token)
      await rm(directory, { recursive: true, force: true })
  }
}

/** Serializes only metadata changes; image building and checksum reads stay outside the lock. */
async function locked<T>(root: string, operation: () => Promise<T>): Promise<T> {
  return serialized(root, () => filesystemLocked(root, operation))
}

async function lease(directory: string): Promise<string> {
  const filename = `lease-${process.pid}-${cacheThreadId}-${randomUUID()}.json`
  await writeFile(join(directory, filename), JSON.stringify({ pid: process.pid, threadId: cacheThreadId }), { flag: 'wx' })
  return filename
}

async function active(directory: string): Promise<boolean> {
  for (const filename of await readdir(directory)) {
    const match = LEASE.exec(filename)
    if (!match)
      continue
    const info = await lstat(join(directory, filename))
    if (!info.isFile() || info.isSymbolicLink() || alive(Number(match[1])))
      return true
    await rm(join(directory, filename), { force: true })
  }
  return false
}

async function readEntry<T>(directory: string, key: string, trustedBuild = false) {
  if (!await owned(directory, key))
    fail('cache entry is not owned by this application')
  const { value, bytes } = await smallJson(join(directory, MANIFEST))
  const record = manifest<T>(value, key)
  await listedArtifacts(directory, new Set(record.files.map(file => file.path)))
  const states = await Promise.all(record.files.map(async (file) => {
    const info = await regularFile(directory, file.path)
    if (info.size !== file.size || info.mtimeMs !== file.mtimeMs)
      fail('cache artifact changed; rebuilding is required')
    return info
  }))
  const signature = `${createHash('sha256').update(bytes).digest('hex')}:${states.map(identity).join('|')}`
  if (!trustedBuild && validated.get(directory) !== signature) {
    for (const [index, file] of record.files.entries()) {
      const hash = await fileHash(join(directory, file.path))
      const after = await regularFile(directory, file.path)
      if (hash !== file.sha256 || identity(after) !== identity(states[index]!))
        fail('cache artifact checksum failed; rebuilding is required')
    }
  }
  validated.set(directory, signature)
  // Bound memory used for stat shortcuts when many sources are visited.
  if (validated.size > 256)
    validated.delete(validated.keys().next().value!)
  const size = record.files.reduce((sum, file) => sum + file.size, bytes.length + (await lstat(join(directory, OWNER))).size)
  if (!Number.isSafeInteger(size))
    fail('invalid cache entry size')
  return { data: record.data, bytes: size }
}

async function removeEntry(directory: string, key: string) {
  if (!await owned(directory, key))
    fail('refusing to remove an unowned cache directory')
  if (await active(directory))
    return false
  await rm(directory, { recursive: true, force: true })
  validated.delete(directory)
  return true
}

/** Called with the short filesystem lock held. Leased entries count against the budget. */
async function prune(root: string, budget: number) {
  const entries: Array<{ directory: string, key: string, bytes: number, time: number }> = []
  let total = 0
  for (const name of await readdir(root)) {
    const match = ENTRY.exec(name)
    if (!match)
      continue
    const directory = join(root, name)
    if (!await owned(directory, match[1]!))
      continue
    try {
      const metadata = await smallJson(join(directory, MANIFEST))
      const data = manifest(metadata.value, match[1]!)
      const bytes = data.files.reduce((sum, file) => sum + file.size, metadata.bytes.length + (await lstat(join(directory, OWNER))).size)
      if (!Number.isSafeInteger(bytes))
        throw new Error('Invalid size')
      const time = await lstat(join(directory, ACCESS)).then(info => info.mtimeMs).catch(() => 0)
      entries.push({ directory, key: match[1]!, bytes, time })
      total += bytes
    }
    catch {
      // Broken entries cannot be useful hits. Only our owned, idle directories are removed.
      await removeEntry(directory, match[1]!)
    }
  }
  entries.sort((a, b) => a.time - b.time || a.key.localeCompare(b.key))
  for (const entry of entries) {
    if (total <= budget)
      break
    if (await removeEntry(entry.directory, entry.key))
      total -= entry.bytes
  }
  if (total > budget)
    fail('disk budget is occupied by active previews; close an image or increase the cache budget')
}

async function initialize(root: string) {
  await mkdir(root, { recursive: true })
  const info = await lstat(root)
  if (!info.isDirectory() || info.isSymbolicLink())
    fail('cache root must be a directory, without a symbolic link')
  if (initialized.has(root))
    return
  await locked(root, async () => {
    for (const name of await readdir(root)) {
      const match = WORK.exec(name)
      if (!match || alive(Number(match[1])))
        continue
      const directory = join(root, name)
      const marker = await smallJson(join(directory, OWNER), 1024).catch(() => null)
      if (marker && object(marker.value) && typeof marker.value.key === 'string' && KEY.test(marker.value.key)
        && await owned(directory, marker.value.key)) {
        await rm(directory, { recursive: true, force: true })
      }
    }
  })
  initialized.add(root)
}

async function existing<T>(root: string, key: string, budget: number): Promise<CacheRecord<T> | null> {
  const directory = join(root, `entry-${key}`)
  const pin = await locked(root, async () => {
    const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT')
        throw error
      return null
    })
    if (!info)
      return null
    if (!await owned(directory, key))
      fail('the entry path is occupied by an unowned directory')
    return lease(directory)
  })
  if (!pin)
    return null
  try {
    const record = await readEntry<T>(directory, key)
    if (record.bytes > budget)
      fail(`entry needs ${record.bytes} bytes, exceeding the ${budget} byte budget`)
    await locked(root, async () => {
      await utimes(join(directory, ACCESS), new Date(), new Date())
      await prune(root, budget)
    })
    return { directory, ...record, hit: true, pin }
  }
  catch (error) {
    await locked(root, async () => {
      await rm(join(directory, pin), { force: true })
      // A valid entry that simply exceeds a smaller caller's budget need not be destroyed.
      if (error instanceof Error && /budget/.test(error.message))
        throw error
      if (!await removeEntry(directory, key))
        fail('a corrupted entry is still in use; close its preview and retry')
    })
    return null
  }
}

async function buildEntry<T>(root: string, key: string, build: (directory: string) => Promise<{ data: T, files: string[] }>, budget: number): Promise<CacheRecord<T>> {
  const hit = await existing<T>(root, key, budget)
  if (hit)
    return hit
  const space = await statfs(root, { bigint: true })
  if (space.bavail * space.bsize < BigInt(Math.min(budget, 16 * 1024 ** 2)))
    fail('insufficient disk space to begin a preview cache entry')
  const work = join(root, `work-${process.pid}-${cacheThreadId}-${randomUUID()}`)
  await mkdir(work)
  await writeFile(join(work, OWNER), JSON.stringify({ format: 'poliframe-fine-art-cache', version: VERSION, key, pid: process.pid, threadId: cacheThreadId }), { flag: 'wx' })
  try {
    const built = await build(work)
    if (!Array.isArray(built.files) || !built.files.length || built.files.length > MAX_FILES || new Set(built.files).size !== built.files.length)
      fail('build must list between 1 and 2048 distinct artifact files')
    const files: CacheFile[] = []
    let artifactBytes = 0
    for (const name of built.files) {
      const path = relativeFile(name)
      const before = await regularFile(work, path)
      artifactBytes += before.size
      if (!Number.isSafeInteger(artifactBytes) || artifactBytes > budget)
        fail(`entry exceeds the ${budget} byte disk budget`)
      const sha256 = await fileHash(join(work, path))
      const after = await regularFile(work, path)
      if (identity(before) !== identity(after))
        fail('build artifact changed while its checksum was recorded')
      files.push({ path, size: after.size, mtimeMs: after.mtimeMs, sha256 })
    }
    const value: Manifest<T> = { version: VERSION, key, data: built.data, files }
    const json = JSON.stringify(value)
    if (!json || Buffer.byteLength(json) > MAX_MANIFEST)
      fail('build metadata exceeds 1 MiB')
    manifest(JSON.parse(json), key)
    await writeFile(join(work, MANIFEST), json, { flag: 'wx' })
    await writeFile(join(work, ACCESS), '', { flag: 'wx' })
    const pin = await lease(work)
    const record = await readEntry<T>(work, key, true)
    if (record.bytes > budget)
      fail(`entry needs ${record.bytes} bytes, exceeding the ${budget} byte budget`)
    const directory = join(root, `entry-${key}`)
    const published = await locked(root, async () => {
      // Another process may have completed the same content-addressed entry.
      if (await lstat(directory).then(() => true).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT')
          throw error
        return false
      })) {
        return false
      }
      await prune(root, budget - record.bytes)
      await rename(work, directory)
      validated.set(directory, validated.get(work)!)
      validated.delete(work)
      return true
    })
    if (!published) {
      const winner = await existing<T>(root, key, budget)
      if (!winner)
        fail('another process produced an invalid entry; retry the preview')
      return winner
    }
    return { directory, ...record, hit: false, pin }
  }
  finally {
    validated.delete(work)
    await rm(work, { recursive: true, force: true })
  }
}

/**
 * Persistent, immutable native preview artifacts. The caller defines the key
 * from source hash, ICC policy and rendering versions; the callback only writes
 * below its supplied directory. Export/proof should bypass this performance cache.
 *
 * The 4 GiB default bounds published artifact + manifest bytes. A new entry is
 * staged before publication and eviction, so peak temporary disk usage can be
 * higher; the image builder must preflight its conversion intermediates.
 * Small lease/lock files are separate, bounded bookkeeping. Call release()
 * after all native reads end. Dead-process work is reclaimed at initialization.
 * Stopped worker threads need cleanupFineArtCacheOwner() from their main process.
 */
export async function acquireFineArtCache<T>(
  rootValue: string,
  key: string,
  build: (directory: string) => Promise<{ data: T, files: string[] }>,
  options: { budgetBytes?: number } = {},
): Promise<{ directory: string, data: T, hit: boolean, release: () => Promise<void> }> {
  if (typeof rootValue !== 'string' || !rootValue || rootValue.includes('\0') || !KEY.test(key))
    fail('invalid cache root or SHA-256 key')
  const budget = options.budgetBytes ?? DEFAULT_BUDGET
  if (!Number.isSafeInteger(budget) || budget < 1)
    fail('disk budget must be a positive integer')
  const root = resolve(rootValue)
  await initialize(root)
  const id = `${root}\0${key}`
  let task = pending.get(id)
  if (!task) {
    task = { waiters: 0, promise: buildEntry(root, key, build, budget) }
    pending.set(id, task)
  }
  task.waiters++
  let record: CacheRecord<T> | undefined
  try {
    record = await task.promise as CacheRecord<T>
    if (record.bytes > budget)
      fail(`entry needs ${record.bytes} bytes, exceeding the ${budget} byte budget`)
    const filename = await locked(root, () => lease(record!.directory))
    const directory = record.directory
    let released = false
    return {
      directory,
      data: structuredClone(record.data),
      hit: record.hit,
      async release() {
        if (released)
          return
        await locked(root, async () => {
          await rm(join(directory, filename), { force: true })
        })
        released = true
      },
    }
  }
  finally {
    task.waiters--
    if (!task.waiters) {
      pending.delete(id)
      const completed = record ?? await task.promise.catch(() => undefined)
      if (completed)
        await locked(root, () => rm(join(completed.directory, completed.pin), { force: true }))
    }
  }
}

/**
 * Main-process lifecycle hook. Call ONLY after the corresponding Worker has
 * exited or its terminate() promise has settled, using its captured threadId.
 * Worker threads share a PID; process liveness alone cannot reclaim their work.
 * Completed immutable entries survive; only that worker's partial builds,
 * leases and abandoned metadata lock are removed.
 */
export async function cleanupFineArtCacheOwner(
  rootValue: string,
  owner: { pid: number, threadId: number },
): Promise<void> {
  if (!isMainThread || owner.pid !== process.pid || !Number.isSafeInteger(owner.threadId) || owner.threadId < 1)
    fail('worker cleanup must be called by its owning main process after termination')
  const root = resolve(rootValue)
  const info = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT')
      throw error
    return null
  })
  if (!info)
    return
  if (!info.isDirectory() || info.isSymbolicLink())
    fail('worker cleanup requires an owned cache directory')
  const matches = (value: unknown) => object(value) && value.pid === owner.pid && value.threadId === owner.threadId
  await serialized(root, async () => {
    // Release a stopped worker's lock before trying to acquire the next lock.
    // Only this PID's main thread may perform this operation, and the local
    // metadata queue serializes it with every normal main-thread cache update.
    const lock = join(root, '.fine-art-cache-lock')
    const lockInfo = await lstat(lock).catch(() => null)
    if (lockInfo?.isDirectory() && !lockInfo.isSymbolicLink()) {
      const marker = await smallJson(join(lock, 'owner.json'), 1024).catch(() => null)
      if (marker && matches(marker.value))
        await rm(lock, { recursive: true, force: true })
    }
    await filesystemLocked(root, async () => {
      for (const name of await readdir(root)) {
        const work = WORK.exec(name)
        if (work && Number(work[1]) === owner.pid && Number(work[2]) === owner.threadId) {
          const directory = join(root, name)
          const marker = await smallJson(join(directory, OWNER), 1024).catch(() => null)
          if (marker && matches(marker.value) && object(marker.value) && typeof marker.value.key === 'string'
            && KEY.test(marker.value.key) && await owned(directory, marker.value.key)) {
            await rm(directory, { recursive: true, force: true })
          }
          continue
        }
        const entry = ENTRY.exec(name)
        if (!entry)
          continue
        const directory = join(root, name)
        if (!await owned(directory, entry[1]!))
          continue
        for (const filename of await readdir(directory)) {
          const lease = LEASE.exec(filename)
          if (!lease || Number(lease[1]) !== owner.pid || Number(lease[2]) !== owner.threadId)
            continue
          // terminate() can interrupt writeFile between creation and its JSON
          // payload. The canonical PID/thread filename plus owned parent is
          // sufficient after the main process has observed that worker exit.
          const marker = await lstat(join(directory, filename)).catch(() => null)
          if (marker?.isFile() && !marker.isSymbolicLink())
            await rm(join(directory, filename), { force: true })
        }
      }
    })
  })
}
