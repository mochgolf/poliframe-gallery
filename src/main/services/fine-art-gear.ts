import type { FineArtGearFile, FineArtGearSnapshot } from '../../shared/fine-art-gear'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import {
  BUNDLED_FINE_ART_GEAR,
  FINE_ART_GEAR_FILE_FORMAT,
  FINE_ART_GEAR_LIMIT,
  FINE_ART_GEAR_VERSION,
  validateFineArtGearFile,
  validateFineArtGearRemove,
  validateFineArtGearSave,
} from '../../shared/fine-art-gear'
import { atomicJson } from './fine-art-projects'

const MAX_GEAR_BYTES = 1024 * 1024
// All handlers in this main process, including multiple store instances, share
// one queue per file. A failed mutation must not poison subsequent operations.
const queues = new Map<string, Promise<void>>()

export class FineArtGearStore {
  readonly file: string
  private readonly queueKey: string

  constructor(private readonly directory: string) {
    this.file = path.resolve(directory, 'gear-v1.json')
    this.queueKey = process.platform === 'win32' ? this.file.toLowerCase() : this.file
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = (queues.get(this.queueKey) ?? Promise.resolve()).then(operation)
    const settled = next.then(() => {}, () => {})
    queues.set(this.queueKey, settled)
    void settled.then(() => {
      if (queues.get(this.queueKey) === settled)
        queues.delete(this.queueKey)
    })
    return next
  }

  private async read(): Promise<FineArtGearFile> {
    let info
    try {
      info = await lstat(this.file)
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return { format: FINE_ART_GEAR_FILE_FORMAT, schemaVersion: FINE_ART_GEAR_VERSION, revision: 0, presets: [] }
      throw error
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_GEAR_BYTES)
      throw new Error('器材库必须是小于 1 MiB 的普通 JSON 文件；原文件已保留。')
    let value: unknown
    try {
      value = JSON.parse(await readFile(this.file, 'utf8'))
    }
    catch {
      throw new Error('器材库无法读取或 JSON 已损坏；原文件已保留，请恢复备份后重试。')
    }
    return validateFineArtGearFile(value)
  }

  private snapshot(file: FineArtGearFile): FineArtGearSnapshot {
    return {
      schemaVersion: FINE_ART_GEAR_VERSION,
      revision: file.revision,
      presets: [
        ...BUNDLED_FINE_ART_GEAR.map(item => structuredClone(item)),
        ...structuredClone(file.presets).sort((a, b) => a.settings.kind.localeCompare(b.settings.kind) || a.settings.name.localeCompare(b.settings.name, 'zh-CN')),
      ],
    }
  }

  private async write(value: FineArtGearFile): Promise<FineArtGearSnapshot> {
    const file = validateFineArtGearFile(value)
    if (Buffer.byteLength(JSON.stringify(file), 'utf8') > MAX_GEAR_BYTES)
      throw new Error('器材库超过 1 MiB，请减少备注或预设数量。')
    await mkdir(this.directory, { recursive: true })
    // Reuse the existing exclusive temporary-file + rename implementation.
    await atomicJson(this.file, file)
    return this.snapshot(file)
  }

  list(): Promise<FineArtGearSnapshot> {
    return this.serial(async () => this.snapshot(await this.read()))
  }

  /** Let application shutdown finish an already requested atomic save. */
  close(): Promise<void> {
    return queues.get(this.queueKey) ?? Promise.resolve()
  }

  async save(value: unknown): Promise<FineArtGearSnapshot> {
    const request = validateFineArtGearSave(value)
    return this.serial(async () => {
      const file = await this.read()
      if (request.id) {
        const index = file.presets.findIndex(item => item.id === request.id)
        const previous = file.presets[index]
        if (!previous || previous.revision !== request.expectedRevision)
          throw new Error('此器材已被修改或删除。请刷新器材库后重新选择，当前编辑内容已保留。')
        if (previous.settings.kind !== request.settings.kind)
          throw new Error('不能更改已保存器材的类型，请另存为新预设。')
        file.presets[index] = { ...previous, revision: previous.revision + 1, settings: request.settings }
      }
      else {
        if (file.presets.length >= FINE_ART_GEAR_LIMIT)
          throw new Error(`最多保存 ${FINE_ART_GEAR_LIMIT} 个自定义器材，请先移除不需要的预设。`)
        file.presets.push({ id: `custom-${randomUUID()}`, revision: 1, source: 'custom', settings: request.settings })
      }
      file.revision++
      return this.write(file)
    })
  }

  async remove(value: unknown): Promise<FineArtGearSnapshot> {
    const request = validateFineArtGearRemove(value)
    return this.serial(async () => {
      const file = await this.read()
      const selected = file.presets.find(item => item.id === request.id)
      if (!selected || selected.revision !== request.expectedRevision)
        throw new Error('此器材已被修改或删除，请刷新器材库后重新选择。')
      file.presets = file.presets.filter(item => item.id !== request.id)
      file.revision++
      return this.write(file)
    })
  }
}
