<script setup lang="ts">
import type { FineArtMetadata } from '../../../shared/fine-art'
import type { FineArtCameraGear, FineArtGearApplyOptions, FineArtGearKind, FineArtGearPreset, FineArtLensGear } from '../../../shared/fine-art-gear'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { applyFineArtGear, fineArtGearLensText, fineArtGearNameKey } from '../../../shared/fine-art-gear'
import { useFineArtGear } from '../../composables/useFineArtGear'

const props = defineProps<{ metadata: FineArtMetadata, disabled?: boolean }>()
const emit = defineEmits<{ apply: [metadata: FineArtMetadata] }>()
const library = useFineArtGear(window.poliframe.fineArt.gear)
const mode = ref<FineArtGearKind>('camera')
const selection = reactive({ camera: '', lens: '' })
const selectedRevision = reactive({ camera: 0, lens: 0 })
const camera = ref<FineArtCameraGear>({ kind: 'camera', name: '我的相机', displayName: '', format: '', notes: '' })
const lens = ref<FineArtLensGear>({ kind: 'lens', name: '我的镜头', displayName: '', focalLength: '', maxAperture: '', notes: '' })
const applyCamera = ref(true)
const applyFormat = ref(false)
const includeFocalLength = ref(false)
const includeMaxAperture = ref(false)
const deleting = ref(false)
const localError = ref('')
const applied = ref('')
const current = computed(() => library.snapshot.value.presets.find(item => item.id === selection[mode.value]))
const draft = computed(() => mode.value === 'camera' ? camera.value : lens.value)
const presets = computed(() => library.snapshot.value.presets.filter(item => item.settings.kind === mode.value))
const locked = computed(() => !!props.disabled || library.busy.value)
const options = computed<FineArtGearApplyOptions>(() => mode.value === 'camera'
  ? { fields: [...(applyCamera.value ? ['camera' as const] : []), ...(applyFormat.value ? ['format' as const] : [])] }
  : { fields: ['lens'], includeFocalLength: includeFocalLength.value, includeMaxAperture: includeMaxAperture.value })
const intended = computed(() => mode.value === 'camera'
  ? [applyCamera.value ? camera.value.displayName : '', applyFormat.value ? camera.value.format : ''].filter(Boolean).join(' · ')
  : fineArtGearLensText(lens.value, options.value))

onMounted(() => {
  void library.load()
})
watch(() => camera.value.format, (value) => {
  if (!value.trim())
    applyFormat.value = false
})
watch(() => lens.value.focalLength, (value) => {
  if (!value.trim())
    includeFocalLength.value = false
})
watch(() => lens.value.maxAperture, (value) => {
  if (!value.trim())
    includeMaxAperture.value = false
})

function uniqueName(base: string) {
  const used = new Set(presets.value.map(item => fineArtGearNameKey(item.settings.name)))
  const stem = base.slice(0, 70)
  let name = stem
  for (let index = 2; used.has(fineArtGearNameKey(name)); index++) name = `${stem} ${index}`
  return name
}
function clearFeedback() {
  deleting.value = false
  localError.value = ''
  applied.value = ''
  if (library.ready.value)
    library.error.value = ''
  library.notice.value = ''
}
function switchKind(kind: FineArtGearKind) {
  mode.value = kind
  clearFeedback()
}
function populate(preset: FineArtGearPreset) {
  selection[preset.settings.kind] = preset.id
  selectedRevision[preset.settings.kind] = preset.revision
  const settings = { ...preset.settings }
  if (preset.source === 'builtin')
    settings.name = uniqueName(`${settings.name}（我的）`)
  if (settings.kind === 'camera') {
    camera.value = settings
    applyCamera.value = true
    applyFormat.value = false
  }
  else {
    lens.value = settings
    includeFocalLength.value = !!settings.focalLength
    includeMaxAperture.value = !!settings.maxAperture
  }
}
function select(event: Event) {
  const id = (event.target as HTMLSelectElement).value
  clearFeedback()
  selection[mode.value] = id
  const preset = presets.value.find(item => item.id === id)
  if (preset)
    populate(preset)
  else
    fromPhotograph()
}
function fromPhotograph() {
  clearFeedback()
  selection[mode.value] = ''
  if (mode.value === 'camera') {
    camera.value = { kind: 'camera', name: uniqueName(props.metadata.camera || '我的相机'), displayName: props.metadata.camera, format: props.metadata.format, notes: '' }
    applyCamera.value = true
    applyFormat.value = false
  }
  else {
    lens.value = { kind: 'lens', name: uniqueName(props.metadata.lens || '我的镜头'), displayName: props.metadata.lens, focalLength: '', maxAperture: '', notes: '' }
    includeFocalLength.value = false
    includeMaxAperture.value = false
  }
}
function duplicate() {
  clearFeedback()
  selection[mode.value] = ''
  draft.value.name = uniqueName(`${draft.value.name}（副本）`)
}
function apply() {
  if (locked.value)
    return
  localError.value = ''
  try {
    emit('apply', applyFineArtGear(props.metadata, draft.value, options.value))
    applied.value = '已写入所选字段，可继续手动修改或撤销。'
  }
  catch (cause) {
    localError.value = cause instanceof Error ? cause.message : String(cause)
  }
}
async function save() {
  if (locked.value || !library.ready.value)
    return
  localError.value = ''
  applied.value = ''
  const selected = current.value
  const result = await library.save({
    settings: { ...draft.value },
    ...(selected?.source === 'custom' ? { id: selected.id, expectedRevision: selectedRevision[mode.value] } : {}),
  })
  if (!result)
    return
  const saved = result.presets.find(item => item.source === 'custom' && item.settings.kind === mode.value && fineArtGearNameKey(item.settings.name) === fineArtGearNameKey(draft.value.name))
  if (saved)
    populate(saved)
}
async function remove() {
  const selected = current.value
  if (locked.value || selected?.source !== 'custom')
    return
  applied.value = ''
  const result = await library.remove({ id: selected.id, expectedRevision: selectedRevision[mode.value] })
  if (result) {
    selection[mode.value] = ''
    deleting.value = false
  }
}
</script>

<template>
  <section
    class="gear-panel"
    aria-label="器材预设"
  >
    <header>
      <h3>器材预设</h3><button
        type="button"
        :disabled="locked"
        @click="library.load()"
      >
        刷新
      </button>
    </header>
    <p class="gear-help">
      选择后可先编辑，再应用到作品。相机和镜头分别保存、分别应用。
    </p>
    <div
      class="gear-tabs"
      role="group"
      aria-label="器材类别"
    >
      <button
        type="button"
        :aria-pressed="mode === 'camera'"
        :disabled="locked"
        @click="switchKind('camera')"
      >
        相机
      </button>
      <button
        type="button"
        :aria-pressed="mode === 'lens'"
        :disabled="locked"
        @click="switchKind('lens')"
      >
        镜头
      </button>
    </div>
    <fieldset :disabled="locked">
      <label class="gear-field">选择{{ mode === 'camera' ? '相机' : '镜头' }}<select
        :value="selection[mode]"
        @change="select"
      >
        <option value="">新建自定义{{ mode === 'camera' ? '相机' : '镜头' }}</option>
        <optgroup
          v-if="presets.some(item => item.source === 'builtin')"
          label="内置起点"
        >
          <option
            v-for="item in presets.filter(item => item.source === 'builtin')"
            :key="item.id"
            :value="item.id"
          >{{ item.settings.name }}</option>
        </optgroup>
        <optgroup
          v-if="presets.some(item => item.source === 'custom')"
          label="我的器材"
        >
          <option
            v-for="item in presets.filter(item => item.source === 'custom')"
            :key="item.id"
            :value="item.id"
          >{{ item.settings.name }}</option>
        </optgroup>
      </select></label>
      <button
        type="button"
        class="gear-text-button"
        @click="fromPhotograph"
      >
        从当前摄影信息新建
      </button>
      <p
        v-if="current?.source === 'builtin'"
        class="gear-help"
      >
        内置内容可直接修改后应用；保存会建立你的副本。
      </p>
      <p
        v-else-if="mode === 'lens' && !presets.length"
        class="gear-help"
      >
        添加实际使用的镜头，避免每张照片重复填写。
      </p>
      <label class="gear-field">预设名称<input
        v-model="draft.name"
        maxlength="80"
        placeholder="用于在器材库中识别"
      ></label>
      <label class="gear-field">{{ mode === 'camera' ? '相机名称' : '镜头名称' }}<input
        v-model="draft.displayName"
        maxlength="240"
        :placeholder="mode === 'camera' ? '写入作品的实际机型' : '写入作品的镜头品牌 / 型号'"
      ></label>
      <label
        v-if="draft.kind === 'camera'"
        class="gear-field"
      >画幅（可选）<input
        v-model="draft.format"
        maxlength="80"
        placeholder="例如 8×10 英寸"
      ></label>
      <div
        v-else
        class="gear-columns"
      >
        <label class="gear-field">焦距（可选）<input
          v-model="draft.focalLength"
          maxlength="80"
          placeholder="例如 300 mm"
        ></label>
        <label class="gear-field">最大光圈（可选）<input
          v-model="draft.maxAperture"
          maxlength="80"
          placeholder="例如 f/5.6"
        ></label>
      </div>
      <label class="gear-field">器材备注（仅存于本机库）<textarea
        v-model="draft.notes"
        maxlength="500"
        rows="2"
        placeholder="昵称、接环或其他器材记录"
      /></label>
      <div class="gear-apply-options">
        <template v-if="mode === 'camera'">
          <label><input
            v-model="applyCamera"
            type="checkbox"
          >写入相机名称</label>
          <label><input
            v-model="applyFormat"
            type="checkbox"
            :disabled="!camera.format.trim()"
          >同时写入画幅</label>
        </template>
        <template v-else>
          <label><input
            v-model="includeFocalLength"
            type="checkbox"
            :disabled="!lens.focalLength.trim()"
          >镜头说明附带焦距</label>
          <label><input
            v-model="includeMaxAperture"
            type="checkbox"
            :disabled="!lens.maxAperture.trim()"
          >附带最大光圈</label>
          <p class="gear-help">
            最大光圈只进入镜头说明，不改本次拍摄光圈、快门或 ISO。
          </p>
        </template>
      </div>
      <p
        v-if="intended"
        class="gear-intended"
      >
        <span>将写入</span>{{ intended }}
      </p>
      <button
        type="button"
        class="gear-apply"
        :disabled="!draft.displayName.trim() || !options.fields.length"
        @click="apply"
      >
        应用到摄影信息
      </button>
      <div class="gear-actions">
        <button
          type="button"
          :disabled="!library.ready.value"
          @click="save"
        >
          {{ current?.source === 'custom' ? '更新预设' : '保存为我的预设' }}
        </button>
        <button
          v-if="current?.source === 'custom'"
          type="button"
          @click="duplicate"
        >
          另存副本
        </button>
        <button
          v-if="current?.source === 'custom'"
          type="button"
          class="gear-delete"
          @click="deleting = !deleting"
        >
          删除
        </button>
      </div>
      <div
        v-if="deleting && current?.source === 'custom'"
        class="gear-confirm"
        role="group"
        aria-label="确认删除器材"
      >
        <p>删除「{{ current.settings.name }}」？作品中已有的文字会保留。</p>
        <button
          type="button"
          @click="deleting = false"
        >
          取消
        </button><button
          type="button"
          class="gear-delete"
          @click="remove"
        >
          确认删除
        </button>
      </div>
    </fieldset>
    <p
      v-if="library.busy.value"
      class="gear-help"
      role="status"
    >
      正在读取或保存器材…
    </p>
    <p
      v-if="localError || library.error.value"
      class="gear-error"
      role="alert"
    >
      {{ localError || library.error.value }}
    </p>
    <p
      v-if="applied || library.notice.value"
      class="gear-notice"
      role="status"
    >
      {{ applied || library.notice.value }}
    </p>
  </section>
</template>

<style scoped>
.gear-panel { padding: 12px; border: 1px solid var(--border); border-radius: 6px; background: var(--muted); margin: 0 0 12px; }
header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
h3 { margin: 0; font-size: 12px; font-weight: 600; color: var(--foreground); }
button, input, select, textarea { font: inherit; }
button { cursor: pointer; border: 1px solid var(--border); border-radius: 4px; padding: 6px 9px; background: var(--background); color: var(--foreground); font-size: 11px; }
button:disabled { cursor: default; opacity: .5; }
button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
.gear-help { color: var(--muted-foreground); line-height: 1.55; font-size: 11px; margin: 6px 0 10px; }
.gear-tabs { display: flex; gap: 5px; margin: 12px 0; }
.gear-tabs button { flex: 1; }
.gear-tabs button[aria-pressed="true"] { background: #9c907320; border-color: #9c9073; color: var(--foreground); }
fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
.gear-field { display: flex; flex-direction: column; gap: 5px; font-size: 11px; color: var(--muted-foreground); margin: 10px 0; }
.gear-field input, .gear-field select, .gear-field textarea { border: 1px solid var(--input); border-radius: 4px; padding: 7px 8px; background: var(--background); color: var(--foreground); width: 100%; min-width: 0; font-size: 12px; }
.gear-field textarea { resize: vertical; }
.gear-columns { display: grid; grid-template-columns: 1fr 1fr; gap: 9px; }
.gear-text-button { padding: 2px 0; background: transparent; border: 0; text-decoration: underline; text-underline-offset: 3px; font-size: 11px; }
.gear-apply-options { display: flex; flex-wrap: wrap; gap: 8px 12px; margin-top: 12px; font-size: 11px; }
.gear-apply-options label { display: flex; align-items: center; gap: 5px; }
.gear-apply-options p { margin-bottom: 0; }
.gear-intended { padding: 9px; border-left: 2px solid #9c9073; background: #9c907315; font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; }
.gear-intended span { display: block; color: var(--muted-foreground); font-size: 10px; margin-bottom: 3px; }
.gear-apply { width: 100%; margin: 6px 0 8px; background: #9c907325; border-color: #9c9073; color: var(--foreground); }
.gear-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.gear-delete { color: #dfaa92; }
.gear-confirm { margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--border); font-size: 11px; line-height: 1.5; }
.gear-confirm button { margin-right: 6px; }
.gear-error { color: #f1cbb8; overflow-wrap: anywhere; font-size: 12px; line-height: 1.5; margin: 10px 0 0; }
.gear-notice { color: #ccdcca; font-size: 11px; line-height: 1.5; margin: 10px 0 0; }
</style>
