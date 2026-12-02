<script setup lang="ts">
import type { FineArtDocument, FineArtInsets, FineArtMetadataField, FineArtPagePreset, FineArtPurpose } from '../../../shared/fine-art'
import { AlertTriangle, ArrowLeftRight, Check, Crop, Download, FolderOpen, Frame, ImagePlus, Layers, Loader2, Redo2, Save, SlidersHorizontal, Type, Undo2, X, ZoomIn, ZoomOut } from '@lucide/vue'
import { useElementSize, useEventListener } from '@vueuse/core'
import { computed, ref, watch } from 'vue'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useFineArtEditor } from '@/composables/useFineArtEditor'
import {
  defaultFineArtDocument,
  FINE_ART_FRAME_PRESETS,
  FINE_ART_MAT_PRESETS,
  FINE_ART_PAGE_PRESETS,
  FINE_ART_PAPER_PRESETS,
  fromMillimetres,
  resetFineArtCrop,
  toMillimetres,
} from '../../../shared/fine-art'
import FineArtCrop from './FineArtCrop.vue'
import FineArtGearPanel from './FineArtGearPanel.vue'
import FineArtNumber from './FineArtNumber.vue'

const emit = defineEmits<{ dirtyChange: [dirty: boolean] }>()
const e = useFineArtEditor()
const tab = ref<'mount' | 'crop' | 'caption' | 'output'>('mount')
const unit = ref<'mm' | 'cm' | 'in' | 'px'>('mm')
const previewStage = ref<HTMLElement>()
const { width: stageWidth, height: stageHeight } = useElementSize(previewStage)
const naturalSize = ref({ width: 0, height: 0 })
const zoom = ref(1)
const draggingOver = ref(false)
let dragDepth = 0
const linkedMargins = ref(false)
const sides: { key: keyof FineArtInsets, label: string }[] = [
  { key: 'top', label: '上' },
  { key: 'right', label: '右' },
  { key: 'bottom', label: '下' },
  { key: 'left', label: '左' },
]
const metadataFields: { key: FineArtMetadataField, label: string, placeholder?: string, wide?: boolean }[] = [
  { key: 'title', label: '作品名称', placeholder: '为这幅作品命名', wide: true },
  { key: 'film', label: '胶片型号', placeholder: '如 Kodak Aerocolor IV 2460', wide: true },
  { key: 'format', label: '实际拍摄画幅', placeholder: '如 8×10、617' },
  { key: 'ei', label: '曝光指数 EI', placeholder: '如 200' },
  { key: 'camera', label: '相机', wide: true },
  { key: 'lens', label: '镜头', wide: true },
  { key: 'aperture', label: '光圈', placeholder: '如 f/22' },
  { key: 'shutter', label: '快门', placeholder: '如 1/60 s' },
  { key: 'iso', label: '标称 ISO' },
  { key: 'date', label: '拍摄日期' },
  { key: 'photographer', label: '摄影师' },
  { key: 'number', label: '作品编号' },
  { key: 'series', label: '系列', wide: true },
  { key: 'location', label: '地点', wide: true },
  { key: 'development', label: '冲洗 / 显影', wide: true },
]
const metadataNames = Object.fromEntries([...metadataFields.map(item => [item.key, item.label]), ['notes', '说明']]) as Record<FineArtMetadataField, string>
const paperNames = { 'cotton-matte': '棉质哑光艺术纸', 'baryta': '钡地纸', 'rc': 'RC 相纸' }
const matNames = { 'warm-white': '暖白', 'cool-white': '冷白', 'neutral-white': '中性白', 'charcoal': '炭灰' }
const projectName = computed(() => e.projectPath.split(/[\\/]/).pop() || e.photo?.name || '未命名工程')
const layout = computed(() => e.geometry.layout)
const outputSize = computed(() => layout.value
  ? `${Math.round(layout.value.widthMm * e.document.output.dpi / 25.4).toLocaleString()} × ${Math.round(layout.value.heightMm * e.document.output.dpi / 25.4).toLocaleString()} px`
  : '—')
const displaySize = computed(() => {
  const { width, height } = naturalSize.value
  if (!width || !height)
    return undefined
  const fit = Math.min(Math.max(1, stageWidth.value - 72) / width, Math.max(1, stageHeight.value - 72) / height, 1)
  return { width: `${width * fit * zoom.value}px`, height: `${height * fit * zoom.value}px` }
})
const purposeLabel = computed(() => ({ display: '数字装裱展示', print: '真实印刷输出', plan: '平面装裱规划' })[e.document.output.purpose])
const operationLabel = computed(() => ({ import: '正在读取照片…', open: '正在打开工程…', save: '正在保存工程…', export: e.cancelling ? '正在取消导出…' : '正在导出高分辨率文件…' })[e.operation ?? 'import'])
const overlapsImage = computed(() => e.document.mount.style === 'window-mat'
  && e.document.mount.overlapMm > Math.min(...Object.values(e.document.mount.paperBorderMm)))

watch(() => e.dirty, value => emit('dirtyChange', value), { immediate: true })
watch(() => e.photo?.id, () => {
  zoom.value = 1
})
watch([stageWidth, stageHeight, zoom], () => {
  if (stageWidth.value > 0 && stageHeight.value > 0)
    e.setPreviewSize(Math.max(stageWidth.value, stageHeight.value) * (window.devicePixelRatio || 1) * zoom.value)
})

function numberInUnit(value: number) {
  return fromMillimetres(value, unit.value, e.document.output.dpi)
}
function mm(value: number) {
  return toMillimetres(value, unit.value, e.document.output.dpi)
}
function textValue(event: Event) {
  return (event.target as HTMLInputElement).value
}
function checked(event: Event) {
  return (event.target as HTMLInputElement).checked
}

function setPagePreset(id: string) {
  const preset = FINE_ART_PAGE_PRESETS.find(item => item.id === id)
  if (!preset) {
    e.update((doc) => {
      doc.page.preset = 'custom'
    })
    return
  }
  e.update((doc) => {
    const landscape = doc.page.widthMm >= doc.page.heightMm
    doc.page.preset = id as FineArtPagePreset
    doc.page.widthMm = landscape ? Math.max(preset.widthMm, preset.heightMm) : Math.min(preset.widthMm, preset.heightMm)
    doc.page.heightMm = landscape ? Math.min(preset.widthMm, preset.heightMm) : Math.max(preset.widthMm, preset.heightMm)
  })
}

function setMargin(side: keyof FineArtInsets, value: number) {
  e.update((doc) => {
    if (linkedMargins.value) {
      for (const key of Object.keys(doc.page.marginsMm) as (keyof FineArtInsets)[]) doc.page.marginsMm[key] = mm(value)
    }
    else {
      doc.page.marginsMm[side] = mm(value)
    }
  })
}

function mountPreset(id: 'gallery' | 'archive' | 'float' | 'book') {
  e.update((doc) => {
    const defaults = defaultFineArtDocument()
    doc.mount = defaults.mount
    doc.mat = defaults.mat
    doc.paper = defaults.paper
    doc.frame = defaults.frame
    doc.presentation = defaults.presentation
    doc.caption = { ...defaults.caption, fields: ['title', 'film', 'format'] }
    if (id === 'archive') {
      doc.mount.style = 'paper'
      doc.frame.enabled = false
      doc.paper.color = '#f8f7f3'
      doc.caption.enabled = true
      doc.caption.fields = ['title', 'number', 'film', 'format']
      doc.caption.fontSizePt = 8
    }
    if (id === 'float') {
      doc.mount.style = 'float'
      doc.mount.floatGapMm = 10
      doc.mount.paperBorderMm = { top: 8, right: 8, bottom: 8, left: 8 }
      doc.frame.widthMm = 4
    }
    if (id === 'book') {
      doc.mount.style = 'paper'
      doc.frame.enabled = false
      doc.paper.color = '#ffffff'
      doc.paper.texture = 0
      doc.presentation.shadows = false
      doc.caption.enabled = true
      doc.caption.fields = ['title', 'photographer']
      doc.caption.fontFamily = 'Inter'
      doc.caption.fontSizePt = 9
    }
  })
}

function setPaper(id: string) {
  const preset = FINE_ART_PAPER_PRESETS.find(item => item.id === id)
  if (preset)
    e.update((doc) => { doc.paper = { preset: preset.id, color: preset.color, texture: preset.texture } })
}

function setMat(id: string) {
  const preset = FINE_ART_MAT_PRESETS.find(item => item.id === id)
  if (preset)
    e.update((doc) => { doc.mat = { ...doc.mat, preset: preset.id, color: preset.color, texture: preset.texture } })
}

function setFrameMaterial(id: string) {
  const preset = FINE_ART_FRAME_PRESETS.find(item => item.id === id)
  if (!preset)
    return
  e.update((doc) => {
    const previous = FINE_ART_FRAME_PRESETS.find(item => item.id === doc.frame.material)
    if (doc.frame.color.toLowerCase() === previous?.color.toLowerCase())
      doc.frame.color = preset.color
    doc.frame.material = preset.id
  })
}

function toggleCaptionField(field: FineArtMetadataField) {
  e.update((doc) => {
    doc.caption.fields = doc.caption.fields.includes(field)
      ? doc.caption.fields.filter(item => item !== field)
      : [...doc.caption.fields, field]
  })
}

function moveCaptionField(index: number, direction: number) {
  e.update((doc) => {
    const target = index + direction
    if (target < 0 || target >= doc.caption.fields.length)
      return
    const field = doc.caption.fields[index]
    doc.caption.fields.splice(index, 1)
    doc.caption.fields.splice(target, 0, field)
  })
}

function purpose(value: FineArtPurpose) {
  e.update((doc) => {
    doc.output.purpose = value
    if (value === 'print') {
      doc.output.format = 'tiff'
      doc.output.depth = 16
    }
  })
}

function format(value: string) {
  e.update((doc) => {
    doc.output.format = value as FineArtDocument['output']['format']
    if (value === 'jpeg')
      doc.output.depth = 8
    else if (value === 'tiff')
      doc.output.depth = 16
  })
}

function imageLoaded(event: Event) {
  const image = event.target as HTMLImageElement
  naturalSize.value = { width: image.naturalWidth, height: image.naturalHeight }
}

function dragEnter(event: DragEvent) {
  if (!Array.from(event.dataTransfer?.types ?? []).includes('Files'))
    return
  dragDepth++
  draggingOver.value = true
}
function dragLeave() {
  dragDepth = Math.max(0, dragDepth - 1)
  if (!dragDepth)
    draggingOver.value = false
}
function drop(event: DragEvent) {
  dragDepth = 0
  draggingOver.value = false
  e.drop(event)
}

useEventListener(window, 'keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.defaultPrevented)
    return
  const key = event.key.toLowerCase()
  if (key === 's') {
    event.preventDefault()
    void e.saveProject()
  }
  else if (key === 'o') {
    event.preventDefault()
    e.requestOpen()
  }
  else if (key === 'z' && !(event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable="true"]'))) {
    event.preventDefault()
    event.shiftKey ? e.redo() : e.undo()
  }
})
</script>

<template>
  <main
    class="fine-art-editor"
    @dragenter.prevent="dragEnter"
    @dragover.prevent
    @dragleave="dragLeave"
    @drop.prevent="drop"
  >
    <header class="fine-art-titlebar">
      <div class="fine-art-brand">
        <Frame :size="16" /><strong>POLIFRAME</strong><span>摄影装裱</span>
      </div>
      <span
        class="fine-art-project"
        :title="e.projectPath || e.photo?.name"
      >{{ projectName }}<span
        v-if="e.dirty"
        class="dirty-dot"
        aria-label="有未保存修改"
      /></span>
      <span class="fine-art-local">本地工作台</span>
    </header>

    <div class="fine-art-topbar">
      <div class="topbar-group">
        <Button
          variant="outline"
          size="lg"
          :disabled="e.busy"
          @click="e.requestImport()"
        >
          <ImagePlus />导入照片
        </Button>
        <Button
          variant="ghost"
          size="lg"
          :disabled="e.busy"
          title="打开工程 · Ctrl/Cmd+O"
          @click="e.requestOpen"
        >
          <FolderOpen />打开
        </Button>
        <Button
          variant="ghost"
          size="lg"
          :disabled="!e.photo || e.busy"
          title="保存工程 · Ctrl/Cmd+S"
          @click="e.saveProject"
        >
          <Save />保存工程<span
            v-if="e.dirty"
            class="dirty-dot"
          />
        </Button>
      </div>
      <div class="topbar-group">
        <Button
          variant="ghost"
          size="icon-lg"
          :disabled="!e.canUndo"
          aria-label="撤销"
          title="撤销 · Ctrl/Cmd+Z"
          @click="e.undo"
        >
          <Undo2 />
        </Button>
        <Button
          variant="ghost"
          size="icon-lg"
          :disabled="!e.canRedo"
          aria-label="重做"
          title="重做 · Ctrl/Cmd+Shift+Z"
          @click="e.redo"
        >
          <Redo2 />
        </Button>
        <span class="toolbar-divider" />
        <Button
          size="lg"
          class="fine-art-export"
          :disabled="!e.photo || e.busy || !!e.geometry.error"
          @click="e.exportImage"
        >
          <Download />导出作品
        </Button>
      </div>
    </div>

    <aside class="fine-art-sidebar">
      <div
        v-if="e.photo"
        class="fine-art-source"
      >
        <img
          :src="e.photo.thumbnail"
          alt="当前原始照片缩略图"
        >
        <div>
          <strong :title="e.photo.name">{{ e.photo.name }}</strong>
          <span>{{ e.photo.width.toLocaleString() }} × {{ e.photo.height.toLocaleString() }} px</span>
          <span
            v-if="e.photo.color"
            :title="e.photo.color.profileSha256 ?? ''"
          >
            {{ e.photo.color.depth === 'ushort' ? '16-bit' : '8-bit' }} · {{ e.photo.color.tagged ? '嵌入 ICC' : e.photo.color.assumedSrgb ? '已指定 sRGB' : '无 ICC' }}
          </span>
        </div>
      </div>
      <label
        v-if="e.photo"
        class="fine-art-import-policy"
      >下次导入 · 无 ICC
        <select
          v-model="e.importPolicy"
          :disabled="e.busy"
          aria-label="下次导入的未标记 ICC 策略"
        >
          <option value="reject">拒绝并提示</option>
          <option value="assume-srgb">仅此次指定 sRGB</option>
        </select>
      </label>
      <nav
        class="fine-art-tabs"
        aria-label="编辑设置"
      >
        <button
          :aria-pressed="tab === 'mount'"
          @click="tab = 'mount'"
        >
          <Layers :size="15" />装裱
        </button>
        <button
          :aria-pressed="tab === 'crop'"
          @click="tab = 'crop'"
        >
          <Crop :size="15" />构图
        </button>
        <button
          :aria-pressed="tab === 'caption'"
          @click="tab = 'caption'"
        >
          <Type :size="15" />文字
        </button>
        <button
          :aria-pressed="tab === 'output'"
          @click="tab = 'output'"
        >
          <SlidersHorizontal :size="15" />输出
        </button>
      </nav>

      <div class="fine-art-controls">
        <p
          v-if="!e.photo"
          class="fine-art-help empty-controls"
        >
          导入照片后，设置构图、装裱和摄影信息。
        </p>
        <fieldset
          :disabled="!e.photo || e.busy"
          class="fine-art-fieldset"
        >
          <template v-if="tab === 'mount'">
            <section class="fine-art-section">
              <div class="fine-art-section-title">
                <h2>装裱起点</h2><span>不改变原图</span>
              </div>
              <div class="fine-art-presets">
                <button @click="mountPreset('gallery')">
                  <span
                    class="preset-symbol gallery"
                    aria-hidden="true"
                  /><strong>美术馆</strong><small>暖白卡纸 · 黑色细框</small>
                </button>
                <button @click="mountPreset('archive')">
                  <span
                    class="preset-symbol archive"
                    aria-hidden="true"
                  /><strong>摄影档案</strong><small>平面相纸 · 信息说明</small>
                </button>
                <button @click="mountPreset('float')">
                  <span
                    class="preset-symbol float"
                    aria-hidden="true"
                  /><strong>悬浮装裱</strong><small>完整纸边 · 轻柔投影</small>
                </button>
                <button @click="mountPreset('book')">
                  <span
                    class="preset-symbol book"
                    aria-hidden="true"
                  /><strong>摄影集</strong><small>纯白页面 · 简洁文字</small>
                </button>
              </div>
            </section>

            <section class="fine-art-section">
              <div class="fine-art-section-title">
                <h2>物理页面</h2><select
                  v-model="unit"
                  class="unit-select"
                  aria-label="尺寸单位"
                >
                  <option value="mm">
                    mm
                  </option><option value="cm">
                    cm
                  </option><option value="in">
                    in
                  </option><option value="px">
                    px
                  </option>
                </select>
              </div>
              <label class="fine-art-field">标准尺寸<select
                aria-label="标准尺寸"
                :value="e.document.page.preset"
                @change="setPagePreset(textValue($event))"
              ><option
                v-for="preset in FINE_ART_PAGE_PRESETS"
                :key="preset.id"
                :value="preset.id"
              >{{ preset.label }}</option><option value="custom">自定义尺寸</option></select></label>
              <div class="fine-art-two-col page-size">
                <FineArtNumber
                  label="宽度"
                  :model-value="numberInUnit(e.document.page.widthMm)"
                  :min="numberInUnit(10)"
                  :max="numberInUnit(2000)"
                  :suffix="unit"
                  @update:model-value="e.update(d => { d.page.widthMm = mm($event); d.page.preset = 'custom' })"
                />
                <FineArtNumber
                  label="高度"
                  :model-value="numberInUnit(e.document.page.heightMm)"
                  :min="numberInUnit(10)"
                  :max="numberInUnit(2000)"
                  :suffix="unit"
                  @update:model-value="e.update(d => { d.page.heightMm = mm($event); d.page.preset = 'custom' })"
                />
              </div>
              <Button
                variant="ghost"
                class="self-start"
                @click="e.update(d => { [d.page.widthMm, d.page.heightMm] = [d.page.heightMm, d.page.widthMm] })"
              >
                <ArrowLeftRight />横竖互换
              </Button>
              <div class="fine-art-section-title subsection-title">
                <h3>四边留白</h3><label class="fine-art-check"><input
                  v-model="linkedMargins"
                  type="checkbox"
                >同步四边</label>
              </div>
              <div class="fine-art-four-col">
                <FineArtNumber
                  v-for="side in sides"
                  :key="side.key"
                  :label="side.label"
                  :model-value="numberInUnit(e.document.page.marginsMm[side.key])"
                  :min="0"
                  :max="numberInUnit(2000)"
                  @update:model-value="setMargin(side.key, $event)"
                />
              </div>
              <div class="fine-art-inline">
                <Button
                  variant="ghost"
                  @click="e.update(d => { const v = d.page.marginsMm.left; d.page.marginsMm = { top: v, right: v, bottom: v, left: v } })"
                >
                  等边留白
                </Button><Button
                  variant="ghost"
                  @click="e.update(d => { d.page.marginsMm.bottom = d.page.marginsMm.top + 10 })"
                >
                  下方加宽 10 mm
                </Button>
              </div>
              <p class="fine-art-help">
                页面不含外框。边距是最小值；保持比例时，空余方向会增加留白，并居中分配，影像不会自动裁切。
              </p>
            </section>

            <section class="fine-art-section">
              <h2>相纸与装裱结构</h2>
              <label class="fine-art-field">装裱方式<select
                aria-label="装裱方式"
                :value="e.document.mount.style"
                @change="e.update(d => { d.mount.style = textValue($event) as FineArtDocument['mount']['style'] })"
              ><option value="window-mat">卡纸开窗</option><option value="paper">相纸 / 摄影集页面</option><option value="float">悬浮装裱</option></select></label>
              <div class="fine-art-color-row">
                <label class="fine-art-field">相纸<select
                  aria-label="相纸"
                  :value="e.document.paper.preset"
                  @change="setPaper(textValue($event))"
                ><option
                  v-for="paper in FINE_ART_PAPER_PRESETS"
                  :key="paper.id"
                  :value="paper.id"
                >{{ paperNames[paper.id] }}</option></select></label><label class="fine-art-color">纸色<input
                  type="color"
                  :value="e.document.paper.color"
                  aria-label="相纸颜色"
                  @input="e.update(d => { d.paper.color = textValue($event) }, 'paper-color')"
                ></label>
              </div>
              <details class="fine-art-details">
                <summary>印相外的相纸边 {{ unit }}</summary><div class="fine-art-four-col">
                  <FineArtNumber
                    v-for="side in sides"
                    :key="side.key"
                    :label="side.label"
                    :model-value="numberInUnit(e.document.mount.paperBorderMm[side.key])"
                    :min="0"
                    :max="numberInUnit(500)"
                    @update:model-value="e.update(d => { d.mount.paperBorderMm[side.key] = mm($event) })"
                  />
                </div>
                <p class="fine-art-help">
                  相纸边为最小保留值；保持比例时，空余方向会增加留白。
                </p>
              </details>
              <template v-if="e.document.mount.style !== 'paper'">
                <div class="fine-art-color-row">
                  <label class="fine-art-field">卡纸 / 背板<select
                    aria-label="卡纸 / 背板"
                    :value="e.document.mat.preset"
                    @change="setMat(textValue($event))"
                  ><option
                    v-for="mat in FINE_ART_MAT_PRESETS"
                    :key="mat.id"
                    :value="mat.id"
                  >{{ matNames[mat.id] }}</option></select></label><label class="fine-art-color">颜色<input
                    type="color"
                    :value="e.document.mat.color"
                    aria-label="卡纸颜色"
                    @input="e.update(d => { d.mat.color = textValue($event) }, 'mat-color')"
                  ></label>
                </div>
                <div
                  v-if="e.document.mount.style === 'window-mat'"
                  class="fine-art-two-col"
                >
                  <FineArtNumber
                    label="卡纸厚度"
                    :model-value="e.document.mat.thicknessMm"
                    :min="0"
                    :max="10"
                    suffix="mm"
                    @update:model-value="e.update(d => { d.mat.thicknessMm = $event })"
                  /><FineArtNumber
                    label="斜切宽度"
                    :model-value="e.document.mat.bevelMm"
                    :min="0"
                    :max="10"
                    suffix="mm"
                    @update:model-value="e.update(d => { d.mat.bevelMm = $event })"
                  />
                </div>
                <FineArtNumber
                  v-if="e.document.mount.style === 'window-mat'"
                  label="卡纸搭接（从纸边向内）"
                  :model-value="e.document.mount.overlapMm"
                  :min="0"
                  :max="100"
                  suffix="mm"
                  @update:model-value="e.update(d => { d.mount.overlapMm = $event })"
                />
                <p
                  v-if="overlapsImage"
                  class="fine-art-help warning-text"
                >
                  搭接已超过相纸边，会遮盖部分影像。设为 0 可完整呈现原始边缘。
                </p>
              </template>
              <FineArtNumber
                v-if="e.document.mount.style === 'float'"
                label="纸张周围悬浮留隙"
                :model-value="e.document.mount.floatGapMm"
                :min="0"
                :max="200"
                suffix="mm"
                @update:model-value="e.update(d => { d.mount.floatGapMm = $event })"
              />
            </section>

            <section class="fine-art-section">
              <div class="fine-art-section-title">
                <h2>外框</h2><label class="fine-art-check"><input
                  type="checkbox"
                  :checked="e.document.frame.enabled"
                  @change="e.update(d => { d.frame.enabled = checked($event) })"
                >显示外框</label>
              </div>
              <template v-if="e.document.frame.enabled">
                <label class="fine-art-field">框体材质<select
                  aria-label="框体材质"
                  :value="e.document.frame.material"
                  @change="setFrameMaterial(textValue($event))"
                ><option value="black-metal">哑光金属细框</option><option value="natural-wood">自然木质框</option></select></label>
                <div class="fine-art-color-row">
                  <FineArtNumber
                    label="正面框宽"
                    :model-value="e.document.frame.widthMm"
                    :min="0.2"
                    :max="100"
                    suffix="mm"
                    @update:model-value="e.update(d => { d.frame.widthMm = $event })"
                  /><label class="fine-art-color">框色<input
                    type="color"
                    :value="e.document.frame.color"
                    aria-label="外框颜色"
                    @input="e.update(d => { d.frame.color = textValue($event) }, 'frame-color')"
                  ></label>
                </div>
              </template>
              <details class="fine-art-details">
                <summary>展示背景与光照</summary><div class="fine-art-detail-body">
                  <div class="fine-art-inline">
                    <label class="fine-art-check"><input
                      type="checkbox"
                      :checked="e.document.presentation.shadows"
                      @change="e.update(d => { d.presentation.shadows = checked($event) })"
                    >柔和投影</label><label class="fine-art-check"><input
                      type="checkbox"
                      :checked="e.document.presentation.textures"
                      @change="e.update(d => { d.presentation.textures = checked($event) })"
                    >材质纹理</label>
                  </div><div class="fine-art-color-row">
                    <FineArtNumber
                      label="框外展示留白"
                      :model-value="e.document.presentation.paddingMm"
                      :min="0"
                      :max="200"
                      suffix="mm"
                      @update:model-value="e.update(d => { d.presentation.paddingMm = $event })"
                    /><label class="fine-art-color">背景<input
                      type="color"
                      :value="e.document.presentation.background"
                      aria-label="展示背景颜色"
                      @input="e.update(d => { d.presentation.background = textValue($event) }, 'background-color')"
                    ></label>
                  </div><p class="fine-art-help">
                    框体、材质和投影用于数字展示，印刷输出不包含这些模拟效果。
                  </p>
                </div>
              </details>
            </section>
          </template>

          <FineArtCrop
            v-else-if="tab === 'crop' && e.photo"
            :photo="e.photo"
            :model-value="e.document.crop"
            @update:model-value="e.update(d => { d.crop = $event }, 'crop')"
            @interaction-start="e.beginInteraction"
            @interaction-end="e.endInteraction"
            @reset="e.update(d => { const reset = resetFineArtCrop(d); d.crop = reset.crop; d.mount.overlapMm = 0 })"
          />

          <template v-else-if="tab === 'caption'">
            <section class="fine-art-section">
              <div class="fine-art-section-title">
                <h2>作品说明</h2><label class="fine-art-check"><input
                  type="checkbox"
                  :checked="e.document.caption.enabled"
                  @change="e.update(d => { d.caption.enabled = checked($event) })"
                >显示文字</label>
              </div>
              <p class="fine-art-help">
                摄影信息独立保存，可完全手工填写。只把勾选的字段排在作品下方。
              </p>
              <div class="fine-art-caption-fields">
                <button
                  v-for="field in metadataFields"
                  :key="field.key"
                  :aria-pressed="e.document.caption.fields.includes(field.key)"
                  @click="toggleCaptionField(field.key)"
                >
                  <Check
                    v-if="e.document.caption.fields.includes(field.key)"
                    :size="10"
                  />{{ field.label }}
                </button><button
                  :aria-pressed="e.document.caption.fields.includes('notes')"
                  @click="toggleCaptionField('notes')"
                >
                  说明
                </button>
              </div>
              <details
                v-if="e.document.caption.fields.length > 1"
                class="fine-art-details"
              >
                <summary>文字顺序</summary><ol class="fine-art-field-order">
                  <li
                    v-for="(field, index) in e.document.caption.fields"
                    :key="field"
                  >
                    <span>{{ metadataNames[field] }}</span><button
                      :disabled="index === 0"
                      :aria-label="`${metadataNames[field]}向前`"
                      @click="moveCaptionField(index, -1)"
                    >
                      ↑
                    </button><button
                      :disabled="index === e.document.caption.fields.length - 1"
                      :aria-label="`${metadataNames[field]}向后`"
                      @click="moveCaptionField(index, 1)"
                    >
                      ↓
                    </button>
                  </li>
                </ol>
              </details>
              <label class="fine-art-field">字体<select
                aria-label="字体"
                :value="e.document.caption.fontFamily"
                @change="e.update(d => { d.caption.fontFamily = textValue($event) })"
              ><option value="Geist Mono">Geist Mono · 档案等宽</option><option value="Inter">Inter · 简洁无衬线</option></select></label>
              <div class="fine-art-two-col">
                <FineArtNumber
                  label="字号"
                  :model-value="e.document.caption.fontSizePt"
                  :min="4"
                  :max="96"
                  :step="0.5"
                  suffix="pt"
                  @update:model-value="e.update(d => { d.caption.fontSizePt = $event })"
                /><FineArtNumber
                  label="行距倍数"
                  :model-value="e.document.caption.lineHeight"
                  :min="1"
                  :max="3"
                  :step="0.05"
                  @update:model-value="e.update(d => { d.caption.lineHeight = $event })"
                />
              </div>
              <div class="fine-art-color-row">
                <label class="fine-art-field">对齐<select
                  aria-label="对齐"
                  :value="e.document.caption.align"
                  @change="e.update(d => { d.caption.align = textValue($event) as FineArtDocument['caption']['align'] })"
                ><option value="left">左对齐</option><option value="center">居中</option><option value="right">右对齐</option></select></label><label class="fine-art-color">文字<input
                  type="color"
                  :value="e.document.caption.color"
                  aria-label="文字颜色"
                  @input="e.update(d => { d.caption.color = textValue($event) }, 'caption-color')"
                ></label>
              </div>
              <div class="fine-art-two-col">
                <FineArtNumber
                  label="与影像间距"
                  :model-value="e.document.caption.gapMm"
                  :min="0"
                  :max="100"
                  suffix="mm"
                  @update:model-value="e.update(d => { d.caption.gapMm = $event })"
                /><FineArtNumber
                  label="文字区最小高度"
                  :model-value="e.document.caption.heightMm"
                  :min="0"
                  :max="500"
                  suffix="mm"
                  @update:model-value="e.update(d => { d.caption.heightMm = $event })"
                />
              </div>
            </section>
            <section class="fine-art-section">
              <h2>摄影信息</h2>
              <FineArtGearPanel
                :metadata="e.document.metadata"
                :disabled="e.busy"
                @apply="metadata => e.update(d => { d.metadata = metadata })"
              />
              <div class="fine-art-two-col">
                <label
                  v-for="field in metadataFields"
                  :key="field.key"
                  class="fine-art-field"
                  :class="{ 'full-width': field.wide }"
                >{{ field.label }}<input
                  type="text"
                  :value="e.document.metadata[field.key]"
                  :placeholder="field.placeholder"
                  maxlength="4000"
                  @input="e.update(d => { d.metadata[field.key] = textValue($event) }, `metadata-${field.key}`)"
                ></label>
              </div><label class="fine-art-field">作品说明<textarea
                :value="e.document.metadata.notes"
                rows="3"
                maxlength="4000"
                @input="e.update(d => { d.metadata.notes = textValue($event) }, 'metadata-notes')"
              /></label>
            </section>
          </template>

          <template v-else-if="tab === 'output'">
            <section class="fine-art-section">
              <h2>输出用途</h2><div class="fine-art-purpose-cards">
                <button
                  :aria-pressed="e.document.output.purpose === 'display'"
                  @click="purpose('display')"
                >
                  <strong>数字装裱展示</strong><span>包含纸面、卡纸、外框和投影</span>
                </button><button
                  :aria-pressed="e.document.output.purpose === 'print'"
                  @click="purpose('print')"
                >
                  <strong>真实印刷输出</strong><span>白纸面、影像与说明文字</span>
                </button>
              </div><p class="fine-art-help">
                切换用途复用同一个工程。印刷模式不烘焙模拟纸纹、外框、背景或投影；当前输出是 RGB 文件，不代替打印机 ICC 软打样。
              </p>
            </section>
            <section class="fine-art-section">
              <h2>文件与精度</h2><div class="fine-art-two-col">
                <label class="fine-art-field">格式<select
                  aria-label="格式"
                  :value="e.document.output.format"
                  @change="format(textValue($event))"
                ><option value="tiff">TIFF</option><option value="png">PNG</option><option value="jpeg">JPEG</option></select></label><label class="fine-art-field">位深<select
                  aria-label="位深"
                  :value="e.document.output.depth"
                  :disabled="e.document.output.format !== 'png'"
                  @change="e.update(d => { d.output.depth = Number(textValue($event)) as 8 | 16 })"
                ><option :value="16">16-bit / 通道</option><option
                  :value="8"
                  :disabled="e.document.output.format === 'tiff'"
                >8-bit / 通道</option></select></label>
              </div><FineArtNumber
                label="输出分辨率"
                :model-value="e.document.output.dpi"
                :min="24"
                :max="1200"
                :step="1"
                suffix="DPI"
                @update:model-value="e.update(d => { d.output.dpi = $event })"
              /><FineArtNumber
                v-if="e.document.output.format === 'jpeg'"
                label="JPEG 质量"
                :model-value="e.document.output.quality"
                :min="1"
                :max="100"
                :step="1"
                @update:model-value="e.update(d => { d.output.quality = $event })"
              /><div class="fine-art-output-summary">
                <strong>{{ outputSize }}</strong><span>{{ e.document.output.depth }}-bit · {{ e.document.output.profile === 'srgb' ? 'sRGB' : 'Display P3' }} · {{ e.document.output.dpi }} DPI</span>
              </div><p class="fine-art-help">
                16-bit 输出用于保留处理精度；8-bit 源图不会因此增加原始细节。
              </p>
            </section>
            <section class="fine-art-section">
              <h2>颜色管理</h2><label class="fine-art-field">输出 ICC<select
                aria-label="输出 ICC"
                :value="e.document.output.profile"
                @change="e.update(d => { d.output.profile = textValue($event) as 'srgb' | 'p3' })"
              ><option value="srgb">sRGB · 通用显示</option><option value="p3">Display P3 · 广色域显示</option></select></label><label class="fine-art-field">没有嵌入 ICC 的源图<select
                aria-label="没有嵌入 ICC 的源图"
                :value="e.document.color.untaggedPolicy"
                @change="e.update(d => { d.color.untaggedPolicy = textValue($event) as 'reject' | 'assume-srgb' })"
              ><option value="reject">拒绝导入并提示</option><option value="assume-srgb">由我明确指定为 sRGB</option></select></label><p class="fine-art-help">
                此设置只用于当前工程。新照片默认拒绝未标记 ICC；如需指定 sRGB，请在“下次导入”中明确选择。指定 profile 不能恢复丢失的颜色信息。
              </p><details class="fine-art-details">
                <summary>颜色转换选项</summary><div class="fine-art-detail-body">
                  <label class="fine-art-field">渲染意图<select
                    aria-label="渲染意图"
                    :value="e.document.color.intent"
                    @change="e.update(d => { d.color.intent = textValue($event) as FineArtDocument['color']['intent'] })"
                  ><option value="relative-colorimetric">相对色度</option><option value="perceptual">感知</option></select></label><label class="fine-art-check"><input
                    type="checkbox"
                    :checked="e.document.color.blackPointCompensation"
                    @change="e.update(d => { d.color.blackPointCompensation = checked($event) })"
                  >黑点补偿</label>
                </div>
              </details>
            </section>
            <section
              v-if="layout"
              class="fine-art-section"
            >
              <h2>尺寸核对</h2><dl class="fine-art-dimensions">
                <div><dt>输出范围</dt><dd>{{ layout.widthMm.toFixed(1) }} × {{ layout.heightMm.toFixed(1) }} mm</dd></div><div><dt>印相区域</dt><dd>{{ layout.image.width.toFixed(1) }} × {{ layout.image.height.toFixed(1) }} mm</dd></div><div><dt>相纸</dt><dd>{{ layout.paper.width.toFixed(1) }} × {{ layout.paper.height.toFixed(1) }} mm</dd></div><div v-if="layout.window">
                  <dt>卡纸开窗</dt><dd>{{ layout.window.width.toFixed(1) }} × {{ layout.window.height.toFixed(1) }} mm</dd>
                </div><div><dt>影像有效分辨率</dt><dd>{{ Math.round(layout.imageDpi) }} PPI</dd></div>
              </dl><p class="fine-art-help">
                这些尺寸用于检查页面关系；实际裁框与开窗还需核对框槽、搭接和制造公差。
              </p>
            </section>
          </template>
        </fieldset>
      </div>
    </aside>

    <section
      class="fine-art-workspace"
      aria-label="作品预览"
    >
      <div class="fine-art-preview-toolbar">
        <div
          class="fine-art-purpose-toggle"
          aria-label="预览用途"
        >
          <button
            :disabled="!e.photo || e.busy"
            :aria-pressed="e.document.output.purpose === 'display'"
            @click="purpose('display')"
          >
            展示效果
          </button><button
            :disabled="!e.photo || e.busy"
            :aria-pressed="e.document.output.purpose === 'print'"
            @click="purpose('print')"
          >
            印刷平面
          </button>
        </div>
        <label class="fine-art-preview-quality">
          <span>预览精度</span>
          <select
            v-model="e.previewQuality"
            aria-label="预览精度"
            :disabled="e.busy"
          >
            <option value="interactive">流畅预览</option>
            <option value="reference">校验预览</option>
          </select>
        </label>
        <span
          v-if="e.photo"
          class="fine-art-preview-state"
        ><Loader2
          v-if="e.rendering"
          :size="12"
          class="animate-spin"
        />{{ e.interacting ? '裁切中 · 松手更新' : e.rendering ? '正在更新预览' : e.previewCurrent ? `${e.previewQuality === 'reference' ? '原精度校验' : '线性浮点预览'}${e.preview?.elapsedMs !== undefined ? ` · ${(e.preview.elapsedMs / 1000).toFixed(2)} s` : ''}` : '等待预览' }}</span>
      </div>
      <p
        v-if="e.photo"
        class="fine-art-preview-note"
      >
        {{ e.previewQuality === 'interactive' ? '流畅预览按视口取样；文字保持最终排版。导出始终从原始高位深图像渲染。' : '校验预览从完整输出栅格缩小；适合检查细边、纹理与深度裁切，耗时较长。' }}
      </p>

      <div
        v-if="e.error"
        class="fine-art-message error"
        role="alert"
      >
        <AlertTriangle :size="15" /><span>{{ e.error }}</span><button
          aria-label="关闭错误提示"
          @click="e.error = ''"
        >
          <X :size="14" />
        </button>
      </div>
      <div
        v-if="e.geometry.error || e.previewError"
        class="fine-art-message error"
        role="alert"
      >
        <AlertTriangle :size="15" /><span>{{ e.geometry.error || e.previewError }}</span><Button
          v-if="!e.geometry.error"
          variant="ghost"
          :disabled="e.rendering"
          @click="e.refreshPreview"
        >
          重试
        </Button>
      </div>
      <div
        v-if="e.notice"
        class="fine-art-message notice"
        role="status"
      >
        <Check :size="15" /><span>{{ e.notice }}</span><Button
          v-if="e.exportPath"
          variant="ghost"
          @click="e.reveal(e.exportPath)"
        >
          显示文件
        </Button><button
          aria-label="关闭提示"
          @click="e.notice = ''"
        >
          <X :size="14" />
        </button>
      </div>

      <div
        ref="previewStage"
        class="fine-art-preview-stage"
        :class="{ 'has-photo': e.photo }"
      >
        <div
          v-if="!e.photo"
          class="fine-art-empty"
        >
          <div class="fine-art-empty-icon">
            <Frame
              :size="42"
              :stroke-width="1"
            />
          </div>
          <p class="fine-art-eyebrow">
            A SPACE FOR THE PHOTOGRAPH
          </p>
          <h1>从一张照片开始</h1>
          <p>让画面、真实底片边缘与留白各得其所。<br>照片和工程保留在本机。</p>
          <Button
            size="lg"
            class="empty-import"
            :disabled="e.busy"
            @click="e.requestImport()"
          >
            <ImagePlus />选择照片
          </Button>
          <span class="fine-art-drop-hint">{{ e.busy ? '正在后台建立色彩管理预览；大图首次导入需要等待…' : '或将照片拖到这里 · 预览缓存保存在本机' }}</span>
          <label class="fine-art-untagged">未标记 ICC 的图片<select
            v-model="e.importPolicy"
            aria-label="未标记 ICC 的导入策略"
            :disabled="e.busy"
          ><option value="reject">拒绝导入并提示</option><option value="assume-srgb">由我指定为 sRGB</option></select></label>
          <button
            class="fine-art-open-link"
            :disabled="e.busy"
            @click="e.requestOpen"
          >
            打开已有工程
          </button>
        </div>
        <div
          v-else-if="e.preview"
          class="fine-art-preview-content"
        >
          <img
            :src="e.preview.dataUrl"
            :alt="`${purposeLabel}：${e.document.metadata.title || e.photo.name}`"
            :style="displaySize"
            :class="{ stale: !e.previewCurrent }"
            draggable="false"
            @load="imageLoaded"
          >
          <div
            v-if="!e.previewCurrent"
            class="fine-art-stale-label"
          >
            {{ e.geometry.error || e.previewError ? '保留上一次有效预览' : '预览更新中' }}
          </div>
        </div>
        <div
          v-else
          class="fine-art-waiting"
        >
          <Loader2
            v-if="e.rendering"
            :size="28"
            class="animate-spin"
          /><AlertTriangle
            v-else-if="e.previewError || e.geometry.error"
            :size="28"
          /><span>{{ e.previewError || e.geometry.error ? '修正设置后更新预览' : '正在准备原生预览…' }}</span>
        </div>
      </div>

      <div
        v-if="e.warnings.length"
        class="fine-art-warnings"
        role="status"
      >
        <AlertTriangle :size="14" /><ul>
          <li
            v-for="warning in e.warnings"
            :key="warning"
          >
            {{ warning }}
          </li>
        </ul>
      </div>
      <div
        v-if="e.operation"
        class="fine-art-operation"
        role="status"
      >
        <Loader2
          :size="15"
          class="animate-spin"
        /><span>{{ operationLabel }}</span><Button
          v-if="e.operation === 'export'"
          variant="ghost"
          :disabled="e.cancelling"
          @click="e.cancelExport"
        >
          取消导出
        </Button>
      </div>

      <footer class="fine-art-statusbar">
        <div class="fine-art-inline">
          <Button
            variant="ghost"
            size="icon-sm"
            :disabled="!e.preview || zoom <= .5"
            aria-label="缩小预览"
            @click="zoom = Math.max(.5, zoom / 1.25)"
          >
            <ZoomOut />
          </Button><button
            class="fine-art-fit"
            :disabled="!e.preview"
            @click="zoom = 1"
          >
            {{ zoom === 1 ? '适合窗口' : `${zoom.toFixed(2)}×` }}
          </button><Button
            variant="ghost"
            size="icon-sm"
            :disabled="!e.preview || zoom >= 4"
            aria-label="放大预览"
            @click="zoom = Math.min(4, zoom * 1.25)"
          >
            <ZoomIn />
          </Button>
        </div>
        <span
          v-if="e.photo"
          class="fine-art-status-size"
        >{{ outputSize }}<span v-if="layout"> · {{ Math.round(layout.imageDpi) }} PPI</span></span>
        <span class="fine-art-save-state">{{ !e.photo ? '原始文件不被覆盖' : e.dirty ? '工程尚未保存' : '工程已保存' }}</span>
      </footer>
    </section>

    <div
      v-if="draggingOver"
      class="fine-art-drop-overlay"
      aria-hidden="true"
    >
      <ImagePlus :size="36" /><strong>放开以导入照片</strong><span>未保存的修改会先向你确认</span>
    </div>

    <Dialog
      :open="!!e.pendingAction"
      @update:open="!$event && e.cancelPending()"
    >
      <DialogContent :show-close-button="false">
        <DialogHeader><DialogTitle>保存当前工程？</DialogTitle><DialogDescription>当前装裱有未保存修改。你可以保存后继续，或放弃修改并{{ e.pendingAction === 'open' ? '打开另一份工程' : '导入另一张照片' }}。</DialogDescription></DialogHeader><p
          v-if="e.error"
          class="fine-art-help warning-text"
          role="alert"
        >
          {{ e.error }}
        </p><DialogFooter>
          <Button
            variant="ghost"
            :disabled="e.busy"
            @click="e.cancelPending"
          >
            取消
          </Button><Button
            variant="outline"
            :disabled="e.busy"
            @click="e.continuePending(false)"
          >
            放弃修改
          </Button><Button
            :disabled="e.busy"
            @click="e.continuePending(true)"
          >
            <Loader2
              v-if="e.operation === 'save'"
              class="animate-spin"
            />保存后继续
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </main>
</template>

<style scoped>
.fine-art-editor { height: 100vh; min-height: 480px; display: grid; grid-template-columns: 332px minmax(0, 1fr); grid-template-rows: 38px 54px minmax(0, 1fr); overflow: hidden; background: var(--background); --fa-warm: #ddcda9; }
.fine-art-titlebar { grid-column: 1/-1; display: flex; align-items: center; gap: 22px; padding: 0 18px 0 84px; border-bottom: 1px solid var(--border); -webkit-app-region: drag; }
.fine-art-brand { display: flex; align-items: center; gap: 8px; white-space: nowrap; }
.fine-art-brand strong { font-size: 10px; letter-spacing: .16em; }
.fine-art-brand > span { color: var(--muted-foreground); font-size: 11px; border-left: 1px solid var(--border); margin-left: 4px; padding-left: 12px; }
.fine-art-project { display: flex; gap: 7px; align-items: center; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--muted-foreground); }
.fine-art-local { margin-left: auto; white-space: nowrap; font-size: 10px; color: var(--muted-foreground); letter-spacing: .06em; }
.dirty-dot { display: inline-block; flex-shrink: 0; width: 5px; height: 5px; border-radius: 50%; background: var(--fa-warm); }
.fine-art-topbar { grid-column: 1/-1; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 16px; border-bottom: 1px solid var(--border); }
.topbar-group { display: flex; align-items: center; gap: 4px; }
.toolbar-divider { height: 19px; border-left: 1px solid var(--border); margin: 0 10px; }
.fine-art-export { min-width: 112px; }
.fine-art-sidebar { display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--border); }
.fine-art-source { display: flex; gap: 11px; padding: 15px 18px; border-bottom: 1px solid var(--border); }
.fine-art-source img { width: 52px; height: 52px; object-fit: contain; background: #121313; border-radius: 3px; }
.fine-art-source > div { display: flex; flex-direction: column; justify-content: center; min-width: 0; gap: 3px; }
.fine-art-source strong { font-size: 11px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fine-art-source span { color: var(--muted-foreground); font-size: 10px; font-variant-numeric: tabular-nums; }
.fine-art-import-policy { display: flex; justify-content: space-between; align-items: center; gap: 7px; padding: 8px 18px; border-bottom: 1px solid var(--border); font-size: 10px; color: var(--muted-foreground); }
.fine-art-import-policy select { min-width: 0; padding: 3px 5px; border: 1px solid var(--input); border-radius: 4px; background: var(--background); color: var(--foreground); font-size: 10px; }
.fine-art-tabs { display: grid; grid-template-columns: repeat(4, 1fr); border-bottom: 1px solid var(--border); padding: 0 12px; }
.fine-art-tabs button { position: relative; display: flex; align-items: center; justify-content: center; gap: 5px; height: 44px; font-size: 11px; color: var(--muted-foreground); }
.fine-art-tabs button[aria-pressed='true'] { color: var(--foreground); }
.fine-art-tabs button[aria-pressed='true']::after { content: ''; position: absolute; bottom: -1px; height: 2px; left: 12px; right: 12px; background: var(--fa-warm); }
.fine-art-controls { scrollbar-color: #65665f #242524; scrollbar-width: thin; overflow-y: auto; min-height: 0; padding: 18px; }
.fine-art-fieldset { display: grid; gap: 0; border: 0; padding: 0; margin: 0; min-width: 0; }
.fine-art-fieldset:disabled { opacity: .42; }
.fine-art-section { display: grid; gap: 13px; padding: 0 0 22px; margin: 0 0 21px; border-bottom: 1px solid var(--border); min-width: 0; }
.fine-art-section:last-child { margin-bottom: 0; padding-bottom: 8px; border-bottom: 0; }
h2 { font-size: 12px; font-weight: 600; letter-spacing: .025em; }
h3 { font-size: 11px; font-weight: 500; }
.fine-art-section-title { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.fine-art-section-title > span { color: var(--muted-foreground); font-size: 10px; }
.subsection-title { padding-top: 7px; }
.fine-art-help { color: var(--muted-foreground); font-size: 11px; line-height: 1.7; }
.empty-controls { margin-bottom: 18px; }
.fine-art-presets { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.fine-art-presets button { display: grid; grid-template-columns: 28px minmax(0, 1fr); column-gap: 8px; align-items: center; padding: 11px 8px; border: 1px solid var(--border); border-radius: 6px; text-align: left; transition: border-color .15s, background .15s; }
.fine-art-presets button:hover:not(:disabled) { border-color: var(--muted-foreground); background: var(--muted); }
.fine-art-presets strong { font-size: 11px; font-weight: 500; }
.fine-art-presets small { grid-column: 1/-1; color: var(--muted-foreground); font-size: 9px; margin-top: 6px; white-space: nowrap; }
.preset-symbol { width: 27px; height: 23px; background: #aaa99e; border: 5px solid #e3dfd1; }
.preset-symbol.gallery { outline: 1px solid #555; }
.preset-symbol.archive { border-bottom-width: 7px; background: #97998f; }
.preset-symbol.float { outline: 1px solid #555; border-width: 3px; box-shadow: 1px 2px 2px #0006; }
.preset-symbol.book { background: linear-gradient(90deg, #b2b3aa 48%, #f2f2ee 48%); border-color: #f2f2ee; border-bottom-width: 7px; }
.fine-art-field { display: grid; gap: 6px; color: var(--muted-foreground); font-size: 11px; min-width: 0; }
.fine-art-field input, .fine-art-field select, .fine-art-field textarea, .fine-art-untagged select { width: 100%; min-width: 0; border: 1px solid var(--input); border-radius: 5px; background: var(--background); padding: 7px 8px; color: var(--foreground); outline: none; font-size: 12px; }
.fine-art-field input, .fine-art-field select { height: 33px; }
.fine-art-field input:focus, .fine-art-field select:focus, .fine-art-field textarea:focus, .fine-art-untagged select:focus { border-color: var(--ring); }
.fine-art-field textarea { resize: vertical; min-height: 68px; }
.fine-art-field input::placeholder { opacity: .55; }
.fine-art-two-col { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.fine-art-four-col { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 7px; }
.full-width { grid-column: 1/-1; }
.fine-art-inline { display: flex; align-items: center; gap: 9px; }
.unit-select { background: var(--background); border: 1px solid var(--input); border-radius: 4px; font-size: 11px; padding: 3px 5px; color: var(--muted-foreground); }
.fine-art-check { display: inline-flex; align-items: center; gap: 6px; color: var(--muted-foreground); font-size: 11px; }
input[type='checkbox'] { accent-color: var(--primary); }
.fine-art-color-row { display: grid; grid-template-columns: minmax(0, 1fr) 44px; gap: 10px; align-items: end; }
.fine-art-color { display: grid; gap: 6px; color: var(--muted-foreground); font-size: 11px; }
input[type='color'] { width: 44px; height: 33px; border: 1px solid var(--input); border-radius: 5px; background: var(--background); padding: 3px; cursor: pointer; }
.fine-art-details { color: var(--muted-foreground); font-size: 11px; }
.fine-art-details summary { cursor: pointer; padding: 5px 0; }
.fine-art-details[open] summary { margin-bottom: 12px; color: var(--foreground); }
.fine-art-detail-body { display: grid; gap: 14px; }
.fine-art-caption-fields { display: flex; flex-wrap: wrap; gap: 5px; }
.fine-art-caption-fields button { display: inline-flex; align-items: center; gap: 3px; border: 1px solid var(--border); border-radius: 4px; padding: 4px 6px; font-size: 10px; color: var(--muted-foreground); }
.fine-art-caption-fields button[aria-pressed='true'] { color: var(--foreground); border-color: #9c9073; background: #9c907315; }
.fine-art-field-order { display: grid; gap: 3px; }
.fine-art-field-order li { display: flex; gap: 5px; align-items: center; padding: 4px 0; }
.fine-art-field-order span { flex: 1; }
.fine-art-field-order button { width: 24px; height: 22px; border: 1px solid var(--border); border-radius: 4px; }
.fine-art-field-order button:disabled { opacity: .3; }
.fine-art-purpose-cards { display: grid; gap: 8px; }
.fine-art-purpose-cards button { text-align: left; display: grid; gap: 5px; padding: 12px; border: 1px solid var(--border); border-radius: 6px; }
.fine-art-purpose-cards button[aria-pressed='true'] { border-color: #9c9073; background: #9c907310; }
.fine-art-purpose-cards strong { font-size: 12px; font-weight: 500; }
.fine-art-purpose-cards span { color: var(--muted-foreground); font-size: 10px; }
.fine-art-output-summary { display: grid; gap: 5px; background: var(--muted); border: 1px solid var(--border); border-radius: 5px; padding: 12px; font-variant-numeric: tabular-nums; }
.fine-art-output-summary strong { font-size: 13px; font-weight: 500; }
.fine-art-output-summary span { color: var(--muted-foreground); font-size: 10px; }
.fine-art-dimensions { display: grid; gap: 9px; font-size: 10px; font-variant-numeric: tabular-nums; }
.fine-art-dimensions > div { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; }
.fine-art-dimensions dt { color: var(--muted-foreground); }
.fine-art-workspace { display: flex; flex-direction: column; min-height: 0; min-width: 0; background: #252625; }
.fine-art-preview-toolbar { min-height: 47px; display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 20px; border-bottom: 1px solid #ffffff0a; }
.fine-art-purpose-toggle { display: flex; gap: 3px; background: #15161670; border: 1px solid #ffffff09; border-radius: 5px; padding: 3px; }
.fine-art-purpose-toggle button { border-radius: 3px; color: #aaa; font-size: 11px; padding: 5px 12px; }
.fine-art-purpose-toggle button[aria-pressed='true'] { background: #42433f; color: #f3f0e8; }
.fine-art-purpose-toggle button:disabled { opacity: .45; }
.fine-art-preview-state { display: inline-flex; align-items: center; gap: 6px; color: #a2a49f; font-size: 10px; }
.fine-art-preview-quality { display: flex; align-items: center; gap: 7px; color: #b4b6b0; font-size: 10px; margin-left: auto; }
.fine-art-preview-quality select { background: #202221; color: #ebe9e2; border: 1px solid #ffffff20; border-radius: 4px; padding: 5px; width: auto; height: 29px; font-size: 11px; }
.fine-art-preview-note { color: #a2a49f; font-size: 10px; padding: 7px 20px; border-bottom: 1px solid #ffffff08; }
.fine-art-preview-stage { position: relative; flex: 1; min-height: 0; min-width: 0; overflow: auto; display: grid; }
.fine-art-preview-content { position: relative; min-width: 100%; min-height: 100%; width: max-content; height: max-content; display: flex; align-items: center; justify-content: center; padding: 36px; }
.fine-art-preview-content img { display: block; max-width: none; object-fit: contain; flex: 0 0 auto; }
.fine-art-preview-content img:not([style]) { max-width: calc(100vw - 430px); max-height: calc(100vh - 260px); }
.fine-art-preview-content img.stale { opacity: .78; }
.fine-art-stale-label { position: absolute; top: 12px; left: 18px; background: #202120c9; color: #d4d6cf; border-radius: 3px; padding: 4px 7px; font-size: 10px; }
.fine-art-empty { margin: auto; display: flex; flex-direction: column; align-items: center; text-align: center; color: #d7d8d1; padding: 36px; max-width: 500px; }
.fine-art-empty-icon { color: #c6bea9; border: 1px solid #d3c6a128; border-radius: 13px; padding: 20px; margin-bottom: 25px; }
.fine-art-eyebrow { font-size: 9px; letter-spacing: .22em; color: #93958c; margin-bottom: 11px; }
.fine-art-empty h1 { font-size: 23px; font-weight: 400; letter-spacing: .1em; margin-bottom: 14px; }
.fine-art-empty > p:not(.fine-art-eyebrow) { color: #96998f; font-size: 12px; line-height: 1.9; }
.empty-import { margin-top: 25px; min-width: 144px; height: 36px; }
.fine-art-drop-hint { font-size: 10px; color: #7f827a; margin-top: 11px; }
.fine-art-untagged { display: grid; grid-template-columns: auto 1fr; align-items: center; gap: 10px; margin-top: 24px; font-size: 10px; color: #96998f; }
.fine-art-untagged select { background: #252625; color: #c6c8bf; font-size: 10px; }
.fine-art-open-link { margin-top: 19px; color: #b9b9ad; font-size: 11px; text-decoration: underline; text-underline-offset: 4px; }
.fine-art-waiting { margin: auto; display: grid; justify-items: center; gap: 15px; color: #b2b5aa; font-size: 12px; padding: 32px; }
.fine-art-statusbar { min-height: 45px; display: flex; align-items: center; gap: 15px; border-top: 1px solid #ffffff0c; padding: 7px 15px; color: #aaa; }
.fine-art-fit { font-size: 10px; width: 58px; text-align: center; font-variant-numeric: tabular-nums; }
.fine-art-status-size { font-size: 10px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.fine-art-save-state { margin-left: auto; font-size: 10px; white-space: nowrap; }
.fine-art-message { display: flex; align-items: flex-start; gap: 9px; padding: 11px 16px; font-size: 11px; line-height: 1.6; }
.fine-art-message > svg { flex-shrink: 0; margin-top: 1px; }
.fine-art-message > span { flex: 1; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
.fine-art-message > button { flex-shrink: 0; }
.fine-art-message.error { background: #593629; color: #f1cbb8; }
.fine-art-message.notice { background: #303d32; color: #ccdcca; }
.fine-art-warnings { display: flex; gap: 9px; color: #cbbd9d; background: #3b382b; padding: 9px 16px; font-size: 10px; line-height: 1.7; max-height: 100px; overflow-y: auto; }
.fine-art-warnings > svg { flex-shrink: 0; margin-top: 2px; }
.warning-text { color: #d6ac78; }
.fine-art-operation { display: flex; align-items: center; gap: 9px; padding: 10px 16px; background: #30342f; color: #ced2c8; font-size: 11px; }
.fine-art-operation > span { flex: 1; }
.fine-art-drop-overlay { pointer-events: none; position: absolute; z-index: 50; inset: 94px 14px 14px; display: flex; flex-direction: column; gap: 15px; justify-content: center; align-items: center; background: #20231ff2; border: 2px dashed #b6a988; border-radius: 10px; color: #e2dac4; }
.fine-art-drop-overlay strong { font-size: 20px; font-weight: 400; }
.fine-art-drop-overlay span { font-size: 12px; color: #a4ab9e; }
button:focus-visible, summary:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
button:not(:disabled), summary { cursor: pointer; }
@media (max-width: 950px) { .fine-art-editor { grid-template-columns: 300px minmax(0, 1fr); } .fine-art-controls { padding: 15px; } .fine-art-status-size { display: none; } .fine-art-local { display: none; } .fine-art-project { margin-left: auto; } .fine-art-preview-state { display: none; } }
@media (max-width: 700px) { .fine-art-editor { grid-template-columns: 260px minmax(0, 1fr); } .fine-art-topbar { padding: 7px; gap: 4px; } .topbar-group { gap: 0; } .fine-art-titlebar { padding-left: 14px; } .fine-art-brand > span { display: none; } .fine-art-presets { grid-template-columns: 1fr; } .fine-art-presets small { grid-column: 2; margin-top: 1px; } .fine-art-save-state { display: none; } .fine-art-empty { padding: 22px; } .fine-art-empty h1 { font-size: 19px; } .fine-art-untagged { grid-template-columns: 1fr; } .fine-art-export { min-width: 0; } .toolbar-divider { margin: 0 4px; } }
</style>
