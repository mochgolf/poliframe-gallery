import type { FineArtCameraGear, FineArtGearFile, FineArtLensGear } from '../src/shared/fine-art-gear'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { registerFineArtGearHandlers } from '../src/main/ipc/fine-art-gear'
import { FineArtGearStore } from '../src/main/services/fine-art-gear'
import { defaultFineArtDocument } from '../src/shared/fine-art'
import {
  applyFineArtGear,
  BUNDLED_FINE_ART_GEAR,
  emptyFineArtGearSnapshot,
  FINE_ART_GEAR_FILE_FORMAT,
  validateFineArtGearDraft,
  validateFineArtGearFile,
} from '../src/shared/fine-art-gear'

const camera: FineArtCameraGear = { kind: 'camera', name: '我的页片相机', displayName: '实际使用的 8×10 相机', format: '8×10 英寸', notes: '镜头板记录\n此备注不写入作品' }
const lens: FineArtLensGear = { kind: 'lens', name: '我的标准镜头', displayName: '我的镜头型号', focalLength: '300 mm', maxAperture: 'f/5.6', notes: '自定义镜头，不推测光学规格' }
let directory: string
let store: FineArtGearStore

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'poliframe-gear-'))
  store = new FineArtGearStore(directory)
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

it('offers editable camera names and generic lens starting points without invented optical specifications', () => {
  const snapshot = emptyFineArtGearSnapshot()
  expect(snapshot.presets.some(item => item.settings.displayName === 'SIGMA fp L')).toBe(true)
  expect(snapshot.presets.some(item => item.settings.displayName === 'FUJIFILM GFX100 II')).toBe(true)
  expect(snapshot.presets.filter(item => item.settings.kind === 'camera')).toHaveLength(5)
  const lenses = snapshot.presets.filter(item => item.settings.kind === 'lens')
  expect(lenses).toHaveLength(2)
  expect(lenses.every(item => item.settings.kind === 'lens' && !item.settings.focalLength && !item.settings.maxAperture)).toBe(true)
  snapshot.presets[0]!.settings.displayName = 'Edited only in this copy'
  expect(BUNDLED_FINE_ART_GEAR[0]!.settings.displayName).toBe('SIGMA fp L')
})

it('validates names, lengths, controls and kind-specific fields before storage', () => {
  expect(validateFineArtGearDraft({ ...camera, name: '  My Camera  ', notes: 'a\r\nb' })).toMatchObject({ name: 'My Camera', notes: 'a\nb' })
  for (const change of [{ name: '' }, { name: ' '.repeat(5) }, { name: 'x'.repeat(81) }, { displayName: 'bad\0name' }, { kind: 'tripod' }, { focalLength: '300 mm' }, { notes: 'x'.repeat(501) }])
    expect(() => validateFineArtGearDraft({ ...camera, ...change })).toThrow()
})

it('applies only selected camera fields and keeps source metadata, exposure and notes unchanged', () => {
  const metadata = { ...defaultFineArtDocument().metadata, camera: '原相机', lens: '原镜头', format: '617', aperture: 'f/22', iso: '100', notes: '作品说明' }
  const before = structuredClone(metadata)
  const named = applyFineArtGear(metadata, camera, { fields: ['camera'] })
  expect(named).toEqual({ ...metadata, camera: camera.displayName })
  const formatOnly = applyFineArtGear(metadata, camera, { fields: ['format'] })
  expect(formatOnly).toEqual({ ...metadata, format: camera.format })
  expect(metadata).toEqual(before)
  expect(() => applyFineArtGear(metadata, { ...camera, format: '' }, { fields: ['format'] })).toThrow(/不会清空/)
  expect(() => applyFineArtGear(metadata, camera, { fields: ['lens'] })).toThrow(/字段/)
  expect(() => applyFineArtGear(metadata, camera, { fields: [] })).toThrow(/字段/)
})

it('resolves lens details as text without changing camera, actual aperture, shutter or ISO', () => {
  const metadata = { ...defaultFineArtDocument().metadata, camera: 'SIGMA fp L', aperture: 'f/22', shutter: '1/4 s', iso: '100', notes: '原说明' }
  expect(applyFineArtGear(metadata, lens, { fields: ['lens'] })).toEqual({ ...metadata, lens: lens.displayName })
  const result = applyFineArtGear(metadata, lens, { fields: ['lens'], includeFocalLength: true, includeMaxAperture: true })
  expect(result).toEqual({ ...metadata, lens: '我的镜头型号 · 300 mm · f/5.6' })
  expect(JSON.parse(JSON.stringify(result))).toEqual(result)
  expect(() => applyFineArtGear(metadata, lens, { fields: ['camera'] })).toThrow()
})

it('persists custom cameras and lenses across restart and supports revision-checked update/delete', async () => {
  expect((await store.list()).presets).toHaveLength(7)
  expect(await readdir(directory)).toEqual([])
  let snapshot = await store.save({ settings: camera })
  const savedCamera = snapshot.presets.find(item => item.source === 'custom')!
  snapshot = await store.save({ settings: lens })
  const savedLens = snapshot.presets.find(item => item.source === 'custom' && item.settings.kind === 'lens')!
  const restarted = new FineArtGearStore(directory)
  expect(await restarted.list()).toEqual(snapshot)
  snapshot = await restarted.save({ id: savedCamera.id, expectedRevision: 1, settings: { ...camera, displayName: '更新后的实际机型' } })
  expect(snapshot.presets.find(item => item.id === savedCamera.id)).toMatchObject({ revision: 2, settings: { displayName: '更新后的实际机型' } })
  const resolvedProject = defaultFineArtDocument()
  resolvedProject.metadata = applyFineArtGear(resolvedProject.metadata, savedLens.settings, { fields: ['lens'], includeFocalLength: true })
  const before = JSON.stringify(resolvedProject)
  await restarted.remove({ id: savedLens.id, expectedRevision: savedLens.revision })
  expect((await new FineArtGearStore(directory).list()).presets.some(item => item.id === savedLens.id)).toBe(false)
  expect(JSON.stringify(resolvedProject)).toBe(before)
  const disk = JSON.parse(await readFile(store.file, 'utf8')) as FineArtGearFile
  expect(disk.format).toBe(FINE_ART_GEAR_FILE_FORMAT)
  expect(disk.schemaVersion).toBe(1)
  expect(disk.presets.every(item => item.source === 'custom')).toBe(true)
  expect((await readdir(directory)).filter(file => file.endsWith('.tmp'))).toEqual([])
})

it('rejects duplicate normalized names, stale writes, builtin changes and unsafe IDs without changing disk bytes', async () => {
  const first = await store.save({ settings: { ...camera, name: 'My Camera' } })
  const saved = first.presets.find(item => item.source === 'custom')!
  const baseline = await readFile(store.file)
  for (const request of [
    { settings: { ...camera, name: ' ＭＹ   ＣＡＭＥＲＡ ' } },
    { settings: { ...camera, name: 'SIGMA fp L' } },
    { id: saved.id, expectedRevision: 99, settings: camera },
    { id: 'builtin:sigma-fp-l', expectedRevision: 1, settings: camera },
    { id: '../../elsewhere', expectedRevision: 1, settings: camera },
    { id: saved.id, expectedRevision: 1, settings: lens },
  ]) {
    await expect(store.save(request)).rejects.toThrow()
    expect(await readFile(store.file)).toEqual(baseline)
  }
  await expect(store.remove({ id: saved.id, expectedRevision: 2 })).rejects.toThrow(/修改或删除/)
  await expect(store.remove({ id: 'builtin:sigma-fp-l', expectedRevision: 1 })).rejects.toThrow(/内置/)
  expect(await readFile(store.file)).toEqual(baseline)
  // Camera and lens libraries deliberately have separate name namespaces.
  expect((await store.save({ settings: { ...lens, name: 'My Camera' } })).presets.filter(item => item.source === 'custom')).toHaveLength(2)
})

it('preserves corrupt or future-version libraries instead of resetting them during save', async () => {
  for (const content of ['{broken', JSON.stringify({ format: FINE_ART_GEAR_FILE_FORMAT, schemaVersion: 2, revision: 1, presets: [] })]) {
    await writeFile(store.file, content)
    await expect(store.list()).rejects.toThrow(/原文件已保留/)
    await expect(store.save({ settings: camera })).rejects.toThrow()
    expect(await readFile(store.file, 'utf8')).toBe(content)
  }
})

it('serializes simultaneous mutations and continues after a rejected update', async () => {
  const second = new FineArtGearStore(directory)
  await Promise.all(Array.from({ length: 12 }, (_, index) => (index % 2 ? store : second).save({ settings: { ...camera, name: `相机 ${index}` } })))
  const pendingFailure = store.save({ settings: { ...camera, name: '相机 0' } })
  const next = second.save({ settings: lens })
  await expect(pendingFailure).rejects.toThrow(/相同名称/)
  const snapshot = await next
  expect(snapshot.presets.filter(item => item.source === 'custom')).toHaveLength(13)
  expect(snapshot.revision).toBe(13)
  expect(validateFineArtGearFile(JSON.parse(await readFile(store.file, 'utf8'))).presets).toHaveLength(13)
})

it('routes IPC requests through the same validated store without accepting arbitrary file paths', async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  registerFineArtGearHandlers((channel, handler) => handlers.set(channel, handler), store)
  await handlers.get('fine-art:gear:save')!({ settings: lens })
  expect(await handlers.get('fine-art:gear:list')!()).toMatchObject({ schemaVersion: 1, revision: 1 })
  await expect(handlers.get('fine-art:gear:save')!({ settings: camera, file: '/outside.json' })).rejects.toThrow(/不支持的字段/)
})
