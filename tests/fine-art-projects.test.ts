import type { FineArtProject } from '../src/main/services/fine-art-projects'
import assert from 'node:assert/strict'
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, it } from 'vitest'
import {
  assertDistinctDestination,
  fileSha256,
  openFineArtProject,
  saveFineArtProject,
} from '../src/main/services/fine-art-projects'
import { defaultFineArtDocument } from '../src/shared/fine-art'

let directory: string
let sourceFile: string
let projectDirectory: string
let projectFile: string

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'poliframe-art-project-'))
  sourceFile = path.join(directory, 'original.png')
  projectDirectory = path.join(directory, 'work')
  projectFile = path.join(projectDirectory, 'flight.pfart.json')
  await mkdir(projectDirectory)
  await sharp({ create: { width: 13, height: 9, channels: 3, background: '#314b62' } })
    .withIccProfile('srgb')
    .png()
    .toFile(sourceFile)
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

async function editProject(change: (project: FineArtProject) => void): Promise<void> {
  const value = JSON.parse(await readFile(projectFile, 'utf8')) as FineArtProject
  change(value)
  await writeFile(projectFile, JSON.stringify(value))
}

describe('portable fine-art projects', () => {
  it('copies the exact original, reopens after rename/relocation, and never modifies the source', async () => {
    const expected = await fileSha256(sourceFile)
    const document = defaultFineArtDocument()
    document.metadata.title = 'Archive study'
    document.metadata.film = 'Manual film entry'
    const saved = await saveFineArtProject(projectFile, document, sourceFile, expected)
    assert.equal(await fileSha256(sourceFile), expected)
    const resource = path.join(projectDirectory, saved.source.path)
    assert.notEqual(resource, sourceFile)
    assert.equal(await fileSha256(resource), expected)
    assert.equal(saved.source.sha256, expected)

    const renamed = path.join(projectDirectory, 'A renamed work.pfart.json')
    await rename(projectFile, renamed)
    const opened = await openFineArtProject(renamed)
    assert.deepEqual(opened.project.document, document)
    assert.equal(opened.sourceFile, await realpath(resource))

    const relocated = path.join(directory, 'moved portfolio')
    await cp(projectDirectory, relocated, { recursive: true })
    await rm(sourceFile)
    await rm(projectDirectory, { recursive: true })
    const portable = await openFineArtProject(path.join(relocated, path.basename(renamed)))
    assert.equal(await fileSha256(portable.sourceFile), expected)
    assert.equal(portable.project.source.originalName, 'original.png')
  })

  it('reuses a verified content-addressed copy and refuses a corrupted existing asset', async () => {
    const document = defaultFineArtDocument()
    const saved = await saveFineArtProject(projectFile, document, sourceFile)
    document.metadata.title = 'Second revision'
    await saveFineArtProject(projectFile, document, sourceFile, saved.source.sha256)
    const assetDirectory = path.dirname(path.join(projectDirectory, saved.source.path))
    assert.equal((await readdir(assetDirectory)).length, 1)
    const previousProject = await readFile(projectFile)
    await writeFile(path.join(projectDirectory, saved.source.path), 'damaged resource')
    await assert.rejects(saveFineArtProject(projectFile, document, sourceFile), /资源校验失败/)
    assert.deepEqual(await readFile(projectFile), previousProject)
    assert.equal(await fileSha256(sourceFile), saved.source.sha256)
  })

  it('refuses a source changed after import and detects changed project assets when reopening', async () => {
    const saved = await saveFineArtProject(projectFile, defaultFineArtDocument(), sourceFile)
    const originalProject = await readFile(projectFile)
    await writeFile(sourceFile, 'new bytes after import')
    await assert.rejects(saveFineArtProject(projectFile, defaultFineArtDocument(), sourceFile, saved.source.sha256), /原图发生了变化/)
    assert.deepEqual(await readFile(projectFile), originalProject)

    const asset = path.join(projectDirectory, saved.source.path)
    const originalBytes = await readFile(asset)
    originalBytes[originalBytes.length - 1] ^= 1 // Same size: this must be caught by the hash, not just stat.
    await writeFile(asset, originalBytes)
    await assert.rejects(openFineArtProject(projectFile), /SHA-256/)
  })

  it('rejects empty input and never replaces the source with a project or follows its output alias', async () => {
    const original = await fileSha256(sourceFile)
    await assert.rejects(saveFineArtProject(sourceFile, defaultFineArtDocument(), sourceFile), /不能覆盖原始照片/)
    const alias = path.join(directory, 'source-alias.png')
    await symlink(sourceFile, alias, 'file')
    await assert.rejects(assertDistinctDestination(alias, sourceFile), /不能覆盖原始照片/)
    assert.equal(await fileSha256(sourceFile), original)
    const empty = path.join(directory, 'empty.png')
    await writeFile(empty, '')
    await assert.rejects(saveFineArtProject(projectFile, defaultFineArtDocument(), empty), /非空/)
  })

  it('rejects unknown project and document schemas before using their resources', async () => {
    const saved = await saveFineArtProject(projectFile, defaultFineArtDocument(), sourceFile)
    await editProject((v) => {
      v.version = 2 as 1
    })
    await assert.rejects(openFineArtProject(projectFile), /格式或版本/)
    await writeFile(projectFile, JSON.stringify(saved))
    await editProject((v) => {
      v.document.schemaVersion = 2 as 1
    })
    await assert.rejects(openFineArtProject(projectFile), /schema/)
    await writeFile(projectFile, 'null')
    await assert.rejects(openFineArtProject(projectFile), /格式或版本/)
  })
})

describe('project resource containment', () => {
  it('rejects absolute, traversing and nested paths even when the resource hash is correct', async () => {
    const saved = await saveFineArtProject(projectFile, defaultFineArtDocument(), sourceFile)
    const assetName = path.basename(saved.source.path)
    for (const resource of [
      `../outside/${assetName}`,
      `/tmp/outside.assets/${assetName}`,
      `C:\\outside.assets\\${assetName}`,
      `flight.assets/../${assetName}`,
      `flight.assets/nested/${assetName}`,
      `.assets/${assetName}`,
    ]) {
      await writeFile(projectFile, JSON.stringify({ ...saved, source: { ...saved.source, path: resource } }))
      await assert.rejects(openFineArtProject(projectFile), /资源路径/)
    }
  })

  it('allows another safely named sibling assets directory when a portfolio is reorganized', async () => {
    const saved = await saveFineArtProject(projectFile, defaultFineArtDocument(), sourceFile)
    const originalDirectory = path.join(projectDirectory, path.dirname(saved.source.path))
    const renamedDirectory = path.join(projectDirectory, 'Shared archive.assets')
    await rename(originalDirectory, renamedDirectory)
    await editProject((v) => {
      v.source.path = `Shared archive.assets/${path.basename(saved.source.path)}`
    })
    const opened = await openFineArtProject(projectFile)
    assert.equal(await fileSha256(opened.sourceFile), saved.source.sha256)
  })

  it('rejects an assets-directory symlink outside the project for both open and save', async () => {
    const saved = await saveFineArtProject(projectFile, defaultFineArtDocument(), sourceFile)
    const assets = path.join(projectDirectory, path.dirname(saved.source.path))
    const outside = path.join(directory, 'outside')
    await rename(assets, outside)
    await symlink(outside, assets, 'junction')
    await assert.rejects(openFineArtProject(projectFile), /工程以外/)
    const outsideBefore = await readdir(outside)
    await assert.rejects(saveFineArtProject(projectFile, defaultFineArtDocument(), sourceFile), /资源目录不能指向/)
    assert.deepEqual(await readdir(outside), outsideBefore)
    assert.equal(await fileSha256(path.join(outside, path.basename(saved.source.path))), saved.source.sha256)
  })

  it('rejects a single asset symlink outside its declared resource directory', async () => {
    const saved = await saveFineArtProject(projectFile, defaultFineArtDocument(), sourceFile)
    const asset = path.join(projectDirectory, saved.source.path)
    const outside = path.join(directory, 'external-copy.png')
    await copyFile(asset, outside)
    await rm(asset)
    await symlink(outside, asset, 'file')
    await assert.rejects(openFineArtProject(projectFile), /工程以外/)
    await assert.rejects(saveFineArtProject(projectFile, defaultFineArtDocument(), sourceFile), /资源校验失败/)
    assert.equal(await fileSha256(outside), saved.source.sha256)
  })
})
