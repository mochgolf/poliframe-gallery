import { randomUUID } from 'node:crypto'
import { lstat, rename, rm } from 'node:fs/promises'
import path from 'node:path'

/**
 * Commit an image and its record, restoring prior files if either rename fails.
 * A process/power failure between the two renames is not a filesystem transaction.
 * The record's output SHA-256 detects such an incomplete pair when comparing it.
 */
export async function publishFineArtFiles(stagedImage: string, stagedRecord: string, destination: string): Promise<void> {
  const recordDestination = `${destination}.render.json`
  if (new Set([stagedImage, stagedRecord, destination, recordDestination].map(v => path.resolve(v))).size !== 4)
    throw new Error('暂存文件与最终输出必须使用不同路径。')
  for (const staged of [stagedImage, stagedRecord]) {
    if (!(await lstat(staged)).isFile())
      throw new Error('输出暂存文件必须是普通文件。')
  }
  for (const target of [destination, recordDestination]) {
    try {
      const existing = await lstat(target)
      if (!existing.isFile() && !existing.isSymbolicLink())
        throw new Error(`不能替换非文件输出目标：${target}`)
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw error
    }
  }
  // Backups survive caller cleanup of the staging directory if rollback fails.
  const id = randomUUID()
  const imageBackup = `${destination}.${id}.backup`
  const recordBackup = `${recordDestination}.${id}.backup`
  let backedImage = false
  let backedRecord = false
  let installedImage = false
  let installedRecord = false
  async function backup(from: string, to: string): Promise<boolean> {
    try {
      await rename(from, to)
      return true
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return false
      throw error
    }
  }
  try {
    backedImage = await backup(destination, imageBackup)
    backedRecord = await backup(recordDestination, recordBackup)
    await rename(stagedImage, destination)
    installedImage = true
    await rename(stagedRecord, recordDestination)
    installedRecord = true
  }
  catch (error) {
    const recoveryErrors: Error[] = []
    async function restore(backedUp: boolean, installed: boolean, backupFile: string, finalFile: string): Promise<void> {
      try {
        if (backedUp)
          await rename(backupFile, finalFile)
        else if (installed)
          await rm(finalFile, { force: true })
      }
      catch (cause) {
        recoveryErrors.push(new Error(`恢复输出失败；原文件备份保留于 ${backupFile}`, { cause }))
      }
    }
    // Attempt both independently; one denied rename must not strand the other file.
    await restore(backedImage, installedImage, imageBackup, destination)
    await restore(backedRecord, installedRecord, recordBackup, recordDestination)
    if (recoveryErrors.length)
      throw new AggregateError([error, ...recoveryErrors], recoveryErrors.map(v => v.message).join('\n'), { cause: error })
    throw error
  }
  // The new pair is already committed. Cleanup failure must not roll it back.
  await Promise.allSettled([
    backedImage ? rm(imageBackup, { force: true }) : Promise.resolve(),
    backedRecord ? rm(recordBackup, { force: true }) : Promise.resolve(),
  ])
}
