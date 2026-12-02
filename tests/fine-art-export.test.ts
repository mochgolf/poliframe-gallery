import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { publishFineArtFiles } from '../src/main/services/fine-art-export'

const faults = vi.hoisted(() => ({ beforeRename: null as ((from: string, to: string) => void) | null }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
      faults.beforeRename?.(String(from), String(to))
      return actual.rename(from, to)
    },
  }
})

let directory: string
let staging: string
let stagedImage: string
let stagedRecord: string
let destination: string
let recordDestination: string

const denied = () => Object.assign(new Error('Injected filesystem rename denial'), { code: 'EACCES' })

beforeEach(async () => {
  faults.beforeRename = null
  directory = await mkdtemp(path.join(tmpdir(), 'poliframe-art-export-'))
  staging = path.join(directory, 'temporary-render')
  await mkdir(staging)
  stagedImage = path.join(staging, 'render.tiff')
  stagedRecord = path.join(staging, 'record.json')
  destination = path.join(directory, 'result.tiff')
  recordDestination = `${destination}.render.json`
  // This transaction layer treats images as opaque bytes; decoder tests live elsewhere.
  await writeFile(stagedImage, 'new rendered image bytes')
  await writeFile(stagedRecord, JSON.stringify({ generation: 'new', outputSha256: 'new-output-hash' }))
})

afterEach(async () => {
  faults.beforeRename = null
  await rm(directory, { recursive: true, force: true })
})

async function oldPair(): Promise<void> {
  await writeFile(destination, 'previous image bytes')
  await writeFile(recordDestination, JSON.stringify({ generation: 'previous', outputSha256: 'previous-output-hash' }))
}

async function assertOldPair(): Promise<void> {
  assert.equal(await readFile(destination, 'utf8'), 'previous image bytes')
  assert.equal(JSON.parse(await readFile(recordDestination, 'utf8')).generation, 'previous')
}

async function assertNoBackup(): Promise<void> {
  assert.ok((await readdir(directory)).every(v => !v.endsWith('.backup')))
}

describe('image and render-record publication', () => {
  it('installs a complete new pair and removes prior-version backups after success', async () => {
    await oldPair()
    await publishFineArtFiles(stagedImage, stagedRecord, destination)
    assert.equal(await readFile(destination, 'utf8'), 'new rendered image bytes')
    assert.equal(JSON.parse(await readFile(recordDestination, 'utf8')).generation, 'new')
    await assertNoBackup()
    await assert.rejects(access(stagedImage))
    await assert.rejects(access(stagedRecord))
  })

  it('restores both prior files if the record rename fails after installing the new image', async () => {
    await oldPair()
    faults.beforeRename = (from, to) => {
      if (from === stagedRecord && to === recordDestination)
        throw denied()
    }
    await assert.rejects(publishFineArtFiles(stagedImage, stagedRecord, destination), /rename denial/)
    await assertOldPair()
    await assertNoBackup()
  })

  it('restores the old pair if installation of the image itself fails', async () => {
    await oldPair()
    faults.beforeRename = (from, to) => {
      if (from === stagedImage && to === destination)
        throw denied()
    }
    await assert.rejects(publishFineArtFiles(stagedImage, stagedRecord, destination), /rename denial/)
    await assertOldPair()
    await assertNoBackup()
  })

  it('restores the image even if moving the old record to backup is denied', async () => {
    await oldPair()
    faults.beforeRename = (from, to) => {
      if (from === recordDestination && to.endsWith('.backup'))
        throw denied()
    }
    await assert.rejects(publishFineArtFiles(stagedImage, stagedRecord, destination), /rename denial/)
    await assertOldPair()
    await assertNoBackup()
    assert.equal(await readFile(stagedImage, 'utf8'), 'new rendered image bytes')
  })

  it('leaves no misleading partial image when there was no previous export', async () => {
    faults.beforeRename = (from, to) => {
      if (from === stagedRecord && to === recordDestination)
        throw denied()
    }
    await assert.rejects(publishFineArtFiles(stagedImage, stagedRecord, destination), /rename denial/)
    await assert.rejects(access(destination))
    await assert.rejects(access(recordDestination))
    await assertNoBackup()
  })

  it('attempts independent recovery and preserves an unrecoverable original outside staging cleanup', async () => {
    await oldPair()
    faults.beforeRename = (from, to) => {
      if (from === stagedRecord && to === recordDestination)
        throw denied()
      if (from.endsWith('.backup') && to === destination)
        throw denied()
    }
    await assert.rejects(publishFineArtFiles(stagedImage, stagedRecord, destination), (error: unknown) => {
      assert.ok(error instanceof AggregateError)
      assert.match(error.message, /原文件备份保留/)
      return true
    })
    assert.equal(JSON.parse(await readFile(recordDestination, 'utf8')).generation, 'previous')
    await rm(staging, { recursive: true }) // Same cleanup performed by the IPC owner.
    const backups = (await readdir(directory)).filter(v => v.endsWith('.backup'))
    assert.equal(backups.length, 1)
    assert.equal(await readFile(path.join(directory, backups[0]!), 'utf8'), 'previous image bytes')
  })

  it('never relocates a directory chosen as an output and rejects overlapping staging paths', async () => {
    await mkdir(destination)
    await writeFile(path.join(destination, 'valuable.txt'), 'preserve this folder')
    await assert.rejects(publishFineArtFiles(stagedImage, stagedRecord, destination), /非文件输出/)
    assert.equal(await readFile(path.join(destination, 'valuable.txt'), 'utf8'), 'preserve this folder')
    await assertNoBackup()
    await assert.rejects(publishFineArtFiles(stagedImage, stagedImage, destination), /不同路径/)
  })
})
