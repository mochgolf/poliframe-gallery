import type { FineArtDocument } from '../../shared/fine-art'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { constants, copyFile, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { validateFineArtDocument } from '../../shared/fine-art'

export const FINE_ART_PROJECT_FORMAT = 'poliframe-fine-art-project'
const MAX_PROJECT_BYTES = 1024 * 1024
const MAX_SOURCE_BYTES = 2 * 1024 * 1024 * 1024

export interface FineArtProject {
  format: typeof FINE_ART_PROJECT_FORMAT
  version: 1
  document: FineArtDocument
  source: { path: string, originalName: string, sha256: string, bytes: number }
}

export async function fileSha256(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file))
    hash.update(chunk)
  return hash.digest('hex')
}

export async function atomicJson(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    await rename(temporary, file)
  }
  finally {
    await rm(temporary, { force: true })
  }
}

export async function assertDistinctDestination(destination: string, source: string): Promise<void> {
  const canonicalSource = await realpath(source)
  let canonicalDestination: string
  try {
    canonicalDestination = await realpath(destination)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw error
    canonicalDestination = path.join(await realpath(path.dirname(destination)), path.basename(destination))
  }
  // Case folding is deliberately conservative on macOS/Windows volumes.
  const normalize = (value: string) => process.platform === 'linux' ? value : value.toLowerCase()
  if (normalize(canonicalSource) === normalize(canonicalDestination))
    throw new Error('不能覆盖原始照片。请选择新的工程或输出文件名。')
}

function assetDirectory(projectFile: string): string {
  const stem = path.basename(projectFile)
    .replace(/\.pfart\.json$/i, '')
    .replace(/\.json$/i, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .split('')
    .map(character => character < ' ' ? '_' : character)
    .join('')
    .replace(/^[. ]+|[. ]+$/g, '')
  return `${stem || 'project'}.assets`
}

function safeAssetDirectory(name: string): boolean {
  return /\.assets$/i.test(name)
    && name.length > '.assets'.length
    && !/[<>:"/\\|?*]/.test(name)
    && ![...name].some(character => character < ' ')
    && name !== '.assets'
    && !name.startsWith('.')
}

function inside(directory: string, file: string): boolean {
  const relative = path.relative(directory, file)
  return relative.length > 0 && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)
}

/** A portable project is a small JSON file and a sibling, content-addressed assets folder. */
export async function saveFineArtProject(
  projectFile: string,
  document: FineArtDocument,
  sourceFile: string,
  expectedSourceSha256?: string,
): Promise<FineArtProject> {
  const validated = validateFineArtDocument(document)
  await assertDistinctDestination(projectFile, sourceFile)
  const sourceStat = await stat(sourceFile)
  if (!sourceStat.isFile() || sourceStat.size < 1 || sourceStat.size > MAX_SOURCE_BYTES)
    throw new Error('原图不是非空普通文件，或超过 2 GiB 文件预算。')
  const hash = await fileSha256(sourceFile)
  if (expectedSourceSha256 && hash !== expectedSourceSha256)
    throw new Error('导入后原图发生了变化。请重新导入后再保存工程。')
  const directoryName = assetDirectory(projectFile)
  const directory = path.join(path.dirname(projectFile), directoryName)
  await mkdir(directory, { recursive: true })
  if (!inside(await realpath(path.dirname(projectFile)), await realpath(directory)))
    throw new Error('工程资源目录不能指向工程目录以外的位置。')
  const ext = /^\.[a-z0-9]{1,8}$/i.test(path.extname(sourceFile)) ? path.extname(sourceFile).toLowerCase() : '.image'
  const assetName = `${hash}${ext}`
  const destination = path.join(directory, assetName)
  try {
    // COPYFILE_EXCL never overwrites either a photograph or an existing resource.
    await copyFile(sourceFile, destination, constants.COPYFILE_EXCL)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
      throw error
  }
  const canonicalAsset = await realpath(destination)
  if (!inside(await realpath(directory), canonicalAsset) || await fileSha256(destination) !== hash)
    throw new Error('工程资源校验失败；已有资源未被覆盖。')
  const assetStat = await stat(canonicalAsset)
  if (!assetStat.isFile() || assetStat.size !== sourceStat.size)
    throw new Error('保存过程中原图大小发生变化，请重试。')
  // A concurrent modification during the copy must never be silently accepted.
  if (await fileSha256(sourceFile) !== hash)
    throw new Error('保存过程中原图发生变化，请重试。')
  const project: FineArtProject = {
    format: FINE_ART_PROJECT_FORMAT,
    version: 1,
    document: validated,
    source: {
      path: `${directoryName}/${assetName}`,
      originalName: path.basename(sourceFile),
      sha256: hash,
      bytes: sourceStat.size,
    },
  }
  await atomicJson(projectFile, project)
  return project
}

export async function openFineArtProject(projectFile: string): Promise<{ project: FineArtProject, sourceFile: string }> {
  const projectStat = await stat(projectFile)
  if (!projectStat.isFile() || projectStat.size > MAX_PROJECT_BYTES)
    throw new Error('工程文件超过 1 MiB 或不是普通文件。')
  const value = JSON.parse(await readFile(projectFile, 'utf8')) as Partial<FineArtProject> | null
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.format !== FINE_ART_PROJECT_FORMAT || value.version !== 1) {
    throw new Error('不支持此工程格式或版本。请使用匹配的 Poliframe Fine Art 版本。')
  }
  const document = validateFineArtDocument(value.document)
  const source = value.source
  if (!source || typeof source.path !== 'string' || typeof source.originalName !== 'string'
    || !/^[a-f0-9]{64}$/.test(source.sha256) || !Number.isSafeInteger(source.bytes)
    || source.bytes < 1 || source.bytes > MAX_SOURCE_BYTES) {
    throw new Error('工程原图记录无效。')
  }
  // The project JSON can be renamed. It still refers to one safe sibling assets
  // directory; the exact hash filename and canonical containment are mandatory.
  const parts = source.path.split('/')
  if (parts.length !== 2 || !safeAssetDirectory(parts[0]!)
    || !new RegExp(`^${source.sha256}\\.[a-z0-9]{1,8}$`).test(parts[1]!)
    || source.path.includes('\\') || source.path.includes('\0')) {
    throw new Error('工程资源路径无效；不允许绝对路径或目录穿越。')
  }
  const base = await realpath(path.dirname(projectFile))
  const sourceFile = await realpath(path.join(base, ...parts))
  const assets = await realpath(path.join(base, parts[0]!))
  if (!inside(base, assets) || !inside(assets, sourceFile))
    throw new Error('工程资源链接指向工程以外，已拒绝打开。')
  const sourceStat = await stat(sourceFile)
  if (!sourceStat.isFile() || sourceStat.size !== source.bytes || await fileSha256(sourceFile) !== source.sha256)
    throw new Error('工程原图丢失或 SHA-256 校验不符。没有替换为其他图片。')
  return { project: { format: FINE_ART_PROJECT_FORMAT, version: 1, document, source }, sourceFile }
}
