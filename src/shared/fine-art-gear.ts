import type { FineArtMetadata } from './fine-art'

export const FINE_ART_GEAR_VERSION = 1 as const
export const FINE_ART_GEAR_LIMIT = 200
export const FINE_ART_GEAR_FILE_FORMAT = 'poliframe-fine-art-gear' as const
export type FineArtGearKind = 'camera' | 'lens'

interface GearCommon {
  kind: FineArtGearKind
  /** Library name can differ from the name written into a photograph. */
  name: string
  displayName: string
  /** Private library notes, never automatically copied into a project. */
  notes: string
}
export interface FineArtCameraGear extends GearCommon {
  kind: 'camera'
  format: string
}
export interface FineArtLensGear extends GearCommon {
  kind: 'lens'
  focalLength: string
  maxAperture: string
}
export type FineArtGearDraft = FineArtCameraGear | FineArtLensGear
export interface FineArtGearPreset {
  id: string
  revision: number
  source: 'builtin' | 'custom'
  settings: FineArtGearDraft
}
export interface FineArtGearSnapshot {
  schemaVersion: typeof FINE_ART_GEAR_VERSION
  revision: number
  presets: FineArtGearPreset[]
}
export interface FineArtGearFile extends FineArtGearSnapshot {
  format: typeof FINE_ART_GEAR_FILE_FORMAT
}
export interface FineArtGearSaveRequest {
  settings: FineArtGearDraft
  /** Omit id/revision to create a new custom preset. */
  id?: string
  expectedRevision?: number
}
export interface FineArtGearRemoveRequest { id: string, expectedRevision: number }
export interface FineArtGearApplyOptions {
  fields: Array<'camera' | 'format' | 'lens'>
  includeFocalLength?: boolean
  includeMaxAperture?: boolean
}
export interface FineArtGearApi {
  list: () => Promise<FineArtGearSnapshot>
  save: (request: FineArtGearSaveRequest) => Promise<FineArtGearSnapshot>
  remove: (request: FineArtGearRemoveRequest) => Promise<FineArtGearSnapshot>
}

// These are names supplied in the project brief and generic film-format
// starting points. No lens model, sensor measurement or exposure is inferred.
export const BUNDLED_FINE_ART_GEAR: readonly FineArtGearPreset[] = [
  { id: 'builtin:sigma-fp-l', revision: 1, source: 'builtin', settings: { kind: 'camera', name: 'SIGMA fp L', displayName: 'SIGMA fp L', format: '', notes: '' } },
  { id: 'builtin:gfx100-ii', revision: 1, source: 'builtin', settings: { kind: 'camera', name: 'FUJIFILM GFX100 II', displayName: 'FUJIFILM GFX100 II', format: '', notes: '' } },
  ...(['4×5', '5×7', '8×10'] as const).map(format => ({
    id: `builtin:large-format-${format.replace('×', 'x')}`,
    revision: 1,
    source: 'builtin' as const,
    settings: { kind: 'camera' as const, name: `${format} 大画幅相机（通用）`, displayName: `${format} 大画幅相机`, format: `${format} 英寸`, notes: '通用起点，可填写实际机型后另存。' },
  })),
  { id: 'builtin:large-format-lens', revision: 1, source: 'builtin', settings: { kind: 'lens', name: '大画幅镜头（通用）', displayName: '大画幅镜头', focalLength: '', maxAperture: '', notes: '请填写实际镜头品牌、型号和规格，不预设焦距或光圈。' } },
  { id: 'builtin:prime-lens', revision: 1, source: 'builtin', settings: { kind: 'lens', name: '定焦镜头（通用）', displayName: '定焦镜头', focalLength: '', maxAperture: '', notes: '请填写实际镜头品牌、型号和规格，不预设焦距或光圈。' } },
]

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('器材预设必须是有效对象。')
  return value as Record<string, unknown>
}
function keys(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some(key => !allowed.includes(key)))
    throw new Error('器材预设包含当前版本不支持的字段。')
}
function text(value: unknown, label: string, maximum: number, required = false, multiline = false): string {
  if (typeof value !== 'string' || value.length > maximum)
    throw new Error(`${label}应为不超过 ${maximum} 字的文字。`)
  const normalized = value.normalize('NFC').replace(/\r\n?/g, '\n').trim()
  const invalid = [...normalized].some((character) => {
    const code = character.codePointAt(0)!
    return (code < 32 && !(multiline && (code === 9 || code === 10))) || (code >= 127 && code <= 159)
  })
  if (invalid || (required && !normalized))
    throw new Error(`${label}${required ? '不能为空，且' : ''}不能包含控制字符。`)
  return normalized
}
function revision(value: unknown, label = '器材版本'): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1)
    throw new Error(`${label}无效，请刷新器材库。`)
  return value as number
}
export function fineArtGearNameKey(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
}
export function validateFineArtGearDraft(value: unknown): FineArtGearDraft {
  const data = record(value)
  if (data.kind !== 'camera' && data.kind !== 'lens')
    throw new Error('器材类型必须是相机或镜头。')
  keys(data, ['kind', 'name', 'displayName', 'notes', ...(data.kind === 'camera' ? ['format'] : ['focalLength', 'maxAperture'])])
  const common = {
    name: text(data.name, '预设名称', 80, true),
    displayName: text(data.displayName, '器材名称', 240, true),
    notes: text(data.notes, '器材备注', 500, false, true),
  }
  return data.kind === 'camera'
    ? { ...common, kind: 'camera', format: text(data.format, '拍摄画幅', 80) }
    : { ...common, kind: 'lens', focalLength: text(data.focalLength, '焦距说明', 80), maxAperture: text(data.maxAperture, '最大光圈说明', 80) }
}
export function validateFineArtGearId(value: unknown): string {
  if (typeof value !== 'string' || !/^custom-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value))
    throw new Error('只能更新或删除自定义器材；内置预设请另存副本。')
  return value
}
export function validateFineArtGearSave(value: unknown): FineArtGearSaveRequest {
  const data = record(value)
  keys(data, ['id', 'expectedRevision', 'settings'])
  const settings = validateFineArtGearDraft(data.settings)
  if (data.id === undefined) {
    if (data.expectedRevision !== undefined)
      throw new Error('新建器材不能指定旧版本。')
    return { settings }
  }
  return { settings, id: validateFineArtGearId(data.id), expectedRevision: revision(data.expectedRevision) }
}
export function validateFineArtGearRemove(value: unknown): FineArtGearRemoveRequest {
  const data = record(value)
  keys(data, ['id', 'expectedRevision'])
  return { id: validateFineArtGearId(data.id), expectedRevision: revision(data.expectedRevision) }
}
export function validateFineArtGearFile(value: unknown): FineArtGearFile {
  const data = record(value)
  keys(data, ['format', 'schemaVersion', 'revision', 'presets'])
  if (data.format !== FINE_ART_GEAR_FILE_FORMAT || data.schemaVersion !== FINE_ART_GEAR_VERSION)
    throw new Error('不支持此器材库版本；原文件已保留。')
  if (!Number.isSafeInteger(data.revision) || (data.revision as number) < 0)
    throw new Error('器材库版本号无效；原文件已保留。')
  if (!Array.isArray(data.presets) || data.presets.length > FINE_ART_GEAR_LIMIT)
    throw new Error(`器材库最多保存 ${FINE_ART_GEAR_LIMIT} 个自定义预设。`)
  const ids = new Set<string>()
  const names = new Set(BUNDLED_FINE_ART_GEAR.map(item => `${item.settings.kind}:${fineArtGearNameKey(item.settings.name)}`))
  const presets = data.presets.map((entry) => {
    const item = record(entry)
    keys(item, ['id', 'revision', 'source', 'settings'])
    const id = validateFineArtGearId(item.id)
    if (item.source !== 'custom' || ids.has(id))
      throw new Error('器材库包含无效或重复的器材编号；原文件已保留。')
    const settings = validateFineArtGearDraft(item.settings)
    const name = `${settings.kind}:${fineArtGearNameKey(settings.name)}`
    if (names.has(name))
      throw new Error('同类器材已有相同名称，请使用另一个预设名称。')
    ids.add(id)
    names.add(name)
    return { id, revision: revision(item.revision), source: 'custom' as const, settings }
  })
  return { format: FINE_ART_GEAR_FILE_FORMAT, schemaVersion: FINE_ART_GEAR_VERSION, revision: data.revision as number, presets }
}
export function emptyFineArtGearSnapshot(): FineArtGearSnapshot {
  return { schemaVersion: FINE_ART_GEAR_VERSION, revision: 0, presets: BUNDLED_FINE_ART_GEAR.map(item => structuredClone(item)) }
}
export function fineArtGearLensText(settings: FineArtLensGear, options: Pick<FineArtGearApplyOptions, 'includeFocalLength' | 'includeMaxAperture'>): string {
  return [settings.displayName, options.includeFocalLength ? settings.focalLength : '', options.includeMaxAperture ? settings.maxAperture : ''].filter(Boolean).join(' · ')
}

/** Resolve values into the project. No stored preset reference or exposure update. */
export function applyFineArtGear(metadata: FineArtMetadata, value: unknown, options: FineArtGearApplyOptions): FineArtMetadata {
  const settings = validateFineArtGearDraft(value)
  const allowed = settings.kind === 'camera' ? ['camera', 'format'] : ['lens']
  if (!Array.isArray(options.fields) || !options.fields.length || new Set(options.fields).size !== options.fields.length
    || options.fields.some(field => !allowed.includes(field))) {
    throw new Error('请选择此器材要写入的摄影信息字段。')
  }
  for (const flag of ['includeFocalLength', 'includeMaxAperture'] as const) {
    if (options[flag] !== undefined && typeof options[flag] !== 'boolean')
      throw new Error('镜头说明选项无效。')
  }
  const next = { ...metadata }
  if (settings.kind === 'camera') {
    if (options.fields.includes('camera'))
      next.camera = settings.displayName
    if (options.fields.includes('format')) {
      if (!settings.format)
        throw new Error('预设尚未填写画幅，不会清空当前作品的画幅。')
      next.format = settings.format
    }
  }
  else if (options.fields.includes('lens')) {
    next.lens = fineArtGearLensText(settings, options)
  }
  return next
}
