<script setup lang="ts">
import type { Photo } from '../../../shared/contracts'
import type { FineArtAspect, FineArtCrop, FineArtRect } from '../../../shared/fine-art'
import { FlipHorizontal2, FlipVertical2, RotateCcw, RotateCw } from '@lucide/vue'
import { computed, onUnmounted, ref } from 'vue'
import { Button } from '@/components/ui/button'
import {
  clampCrop,
  expandedImageSize,
  FINE_ART_ASPECT_PRESETS,
  fitCropAspect,
  moveCrop,
  zoomCrop,
} from '../../../shared/fine-art'
import FineArtNumber from './FineArtNumber.vue'

const props = defineProps<{ photo: Photo, modelValue: FineArtCrop }>()
const emit = defineEmits<{
  'update:modelValue': [crop: FineArtCrop]
  'reset': []
  'interactionStart': []
  'interactionEnd': []
}>()
const stage = ref<HTMLElement>()
const dragging = ref(false)
const thirds = ref(true)
const box = computed(() => expandedImageSize(props.photo, props.modelValue.rotation))
const selectionStyle = computed(() => ({
  left: `${props.modelValue.rect.x * 100}%`,
  top: `${props.modelValue.rect.y * 100}%`,
  width: `${props.modelValue.rect.width * 100}%`,
  height: `${props.modelValue.rect.height * 100}%`,
}))
const sourceStyle = computed(() => ({
  width: `${props.photo.width / box.value.width * 100}%`,
  height: `${props.photo.height / box.value.height * 100}%`,
  transform: `translate(-50%, -50%) scale(${props.modelValue.flipX ? -1 : 1}, ${props.modelValue.flipY ? -1 : 1}) rotate(${props.modelValue.rotation}deg)`,
}))
const lockedRatio = computed(() => {
  if (props.modelValue.aspect === 'free')
    return null
  if (props.modelValue.aspect === 'original')
    return 1
  const fit = fitCropAspect(props.photo, props.modelValue.rotation, props.modelValue.aspect, undefined, props.modelValue.orientation)
  return fit.width / fit.height
})

function update(values: Partial<FineArtCrop>) {
  emit('update:modelValue', { ...props.modelValue, ...values })
}

function setAspect(aspect: FineArtAspect) {
  update({
    aspect,
    rect: fitCropAspect(props.photo, props.modelValue.rotation, aspect, props.modelValue.rect, props.modelValue.orientation),
  })
}

function setOrientation(orientation: FineArtCrop['orientation']) {
  update({
    orientation,
    rect: fitCropAspect(props.photo, props.modelValue.rotation, props.modelValue.aspect, props.modelValue.rect, orientation),
  })
}

function setRotation(rotation: number) {
  const normal = ((rotation + 180) % 360 + 360) % 360 - 180
  const previousFit = fitCropAspect(props.photo, props.modelValue.rotation, props.modelValue.aspect, props.modelValue.rect, props.modelValue.orientation)
  const fitted = fitCropAspect(props.photo, normal, props.modelValue.aspect, props.modelValue.rect, props.modelValue.orientation)
  const zoomFactor = previousFit.width / props.modelValue.rect.width
  update({ rotation: normal, rect: props.modelValue.aspect === 'free' ? fitted : zoomCrop(fitted, zoomFactor) })
}

function setCoordinate(key: keyof FineArtRect, value: number) {
  const rect = { ...props.modelValue.rect, [key]: value / 100 }
  if (lockedRatio.value && key === 'width') {
    rect.height = rect.width / lockedRatio.value
    if (rect.height > 1) {
      rect.height = 1
      rect.width = lockedRatio.value
    }
  }
  if (lockedRatio.value && key === 'height') {
    rect.width = rect.height * lockedRatio.value
    if (rect.width > 1) {
      rect.width = 1
      rect.height = 1 / lockedRatio.value
    }
  }
  update({ rect: clampCrop(rect) })
}

function zoom(factor: number) {
  update({ rect: zoomCrop(props.modelValue.rect, factor) })
}

let stopDrag: (() => void) | undefined
function drag(event: PointerEvent, handle = '') {
  if (event.button !== 0 || !stage.value)
    return
  event.preventDefault()
  stopDrag?.()
  const target = event.currentTarget as HTMLElement
  const bounds = stage.value.getBoundingClientRect()
  if (!bounds.width || !bounds.height)
    return
  const start = { ...props.modelValue.rect }
  const x = event.clientX
  const y = event.clientY
  const ratio = lockedRatio.value
  emit('interactionStart')
  dragging.value = true
  target.setPointerCapture(event.pointerId)

  let frame = 0
  let latest: { clientX: number, clientY: number } | undefined
  const applyMove = (ev: { clientX: number, clientY: number }) => {
    const dx = (ev.clientX - x) / bounds.width
    const dy = (ev.clientY - y) / bounds.height
    if (!handle) {
      update({ rect: moveCrop(start, dx, dy) })
      return
    }
    const left = handle.includes('w')
    const top = handle.includes('n')
    const anchorX = left ? start.x + start.width : start.x
    const anchorY = top ? start.y + start.height : start.y
    const maxWidth = left ? anchorX : 1 - anchorX
    const maxHeight = top ? anchorY : 1 - anchorY
    let width = Math.max(0.01, Math.min(maxWidth, start.width + (left ? -dx : dx)))
    let height = Math.max(0.01, Math.min(maxHeight, start.height + (top ? -dy : dy)))
    if (ratio) {
      if (Math.abs(dx) >= Math.abs(dy))
        height = width / ratio
      else width = height * ratio
      const shrink = Math.min(1, maxWidth / width, maxHeight / height)
      width *= shrink
      height *= shrink
    }
    update({ rect: clampCrop({ x: left ? anchorX - width : anchorX, y: top ? anchorY - height : anchorY, width, height }) })
  }
  const move = (ev: PointerEvent) => {
    latest = { clientX: ev.clientX, clientY: ev.clientY }
    if (!frame) {
      frame = requestAnimationFrame(() => {
        frame = 0
        if (latest)
          applyMove(latest)
        latest = undefined
      })
    }
  }
  const end = () => {
    if (frame)
      cancelAnimationFrame(frame)
    frame = 0
    if (latest)
      applyMove(latest)
    latest = undefined
    target.removeEventListener('pointermove', move)
    target.removeEventListener('pointerup', end)
    target.removeEventListener('pointercancel', end)
    target.removeEventListener('lostpointercapture', end)
    dragging.value = false
    emit('interactionEnd')
    stopDrag = undefined
  }
  target.addEventListener('pointermove', move)
  target.addEventListener('pointerup', end)
  target.addEventListener('pointercancel', end)
  target.addEventListener('lostpointercapture', end)
  stopDrag = end
}

function nudge(event: KeyboardEvent) {
  const steps: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
  const step = steps[event.key]
  if (!step)
    return
  event.preventDefault()
  const distance = event.shiftKey ? 10 : 1
  update({ rect: moveCrop(props.modelValue.rect, step[0] * distance / box.value.width, step[1] * distance / box.value.height) })
}

onUnmounted(() => {
  stopDrag?.()
  emit('interactionEnd')
})
</script>

<template>
  <div class="fine-art-crop">
    <div class="crop-heading">
      <h2>重新构图</h2>
      <label><input
        v-model="thirds"
        type="checkbox"
      > 三分线</label>
    </div>
    <p class="crop-help">
      拖动选框或四角调整取景。右侧显示原生渲染的最终效果。
    </p>
    <div class="crop-reference">
      <div
        ref="stage"
        class="crop-stage"
        :style="{ aspectRatio: box.width / box.height, width: `min(100%, ${box.width / box.height * 230}px)` }"
      >
        <img
          :src="photo.thumbnail"
          alt="原图裁切参考"
          class="crop-source"
          :style="sourceStyle"
          draggable="false"
        >
        <div
          class="crop-selection"
          :class="{ dragging }"
          :style="selectionStyle"
          tabindex="0"
          role="group"
          aria-label="裁切选框，可用方向键移动，Shift加速"
          @pointerdown="drag($event)"
          @keydown="nudge"
        >
          <svg
            v-if="thirds"
            viewBox="0 0 3 3"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <path d="M1 0V3 M2 0V3 M0 1H3 M0 2H3" />
          </svg>
          <button
            v-for="handle in ['nw', 'ne', 'sw', 'se']"
            :key="handle"
            class="crop-handle"
            :class="handle"
            tabindex="-1"
            :aria-label="`调整裁切角 ${handle}`"
            @pointerdown.stop="drag($event, handle)"
          />
        </div>
      </div>
    </div>
    <div class="crop-resolution">
      <span>裁切参考</span>
      <span>{{ Math.round(box.width * modelValue.rect.width).toLocaleString() }} × {{ Math.round(box.height * modelValue.rect.height).toLocaleString() }} px</span>
    </div>
    <label class="crop-select-label">
      画幅比例
      <select
        aria-label="画幅比例"
        :value="modelValue.aspect"
        @change="setAspect(($event.target as HTMLSelectElement).value as FineArtAspect)"
      >
        <option
          v-for="preset in FINE_ART_ASPECT_PRESETS"
          :key="preset.id"
          :value="preset.id"
        >
          {{ preset.id === 'original' ? '原始画幅' : preset.id === 'free' ? '自由裁切' : preset.label }}
        </option>
      </select>
    </label>
    <div class="crop-actions">
      <Button
        variant="outline"
        :aria-pressed="modelValue.orientation === 'landscape'"
        :disabled="['free', 'original', '6x6'].includes(modelValue.aspect)"
        @click="setOrientation('landscape')"
      >
        横向
      </Button>
      <Button
        variant="outline"
        :aria-pressed="modelValue.orientation === 'portrait'"
        :disabled="['free', 'original', '6x6'].includes(modelValue.aspect)"
        @click="setOrientation('portrait')"
      >
        竖向
      </Button>
      <span class="crop-spacer" />
      <Button
        variant="outline"
        aria-label="缩小取景"
        @click="zoom(1 / 1.1)"
      >
        −
      </Button>
      <Button
        variant="outline"
        aria-label="放大取景"
        @click="zoom(1.1)"
      >
        ＋
      </Button>
    </div>
    <div class="crop-number-grid">
      <FineArtNumber
        label="左侧 X"
        :model-value="modelValue.rect.x * 100"
        :min="0"
        :max="100"
        suffix="%"
        @update:model-value="setCoordinate('x', $event)"
      />
      <FineArtNumber
        label="上侧 Y"
        :model-value="modelValue.rect.y * 100"
        :min="0"
        :max="100"
        suffix="%"
        @update:model-value="setCoordinate('y', $event)"
      />
      <FineArtNumber
        label="宽度"
        :model-value="modelValue.rect.width * 100"
        :min="1"
        :max="100"
        suffix="%"
        @update:model-value="setCoordinate('width', $event)"
      />
      <FineArtNumber
        label="高度"
        :model-value="modelValue.rect.height * 100"
        :min="1"
        :max="100"
        suffix="%"
        @update:model-value="setCoordinate('height', $event)"
      />
    </div>
    <div class="crop-divider" />
    <FineArtNumber
      label="旋转 / 水平微调"
      :model-value="modelValue.rotation"
      :min="-180"
      :max="180"
      :step="0.1"
      suffix="°"
      @update:model-value="setRotation"
    />
    <input
      class="crop-angle"
      type="range"
      min="-10"
      max="10"
      step="0.05"
      :value="Math.max(-10, Math.min(10, modelValue.rotation))"
      aria-label="水平微调，负10至正10度"
      @pointerdown="emit('interactionStart')"
      @input="setRotation(Number(($event.target as HTMLInputElement).value))"
      @change="emit('interactionEnd')"
      @pointerup="emit('interactionEnd')"
      @lostpointercapture="emit('interactionEnd')"
      @blur="emit('interactionEnd')"
      @pointercancel="emit('interactionEnd')"
    >
    <div class="crop-actions">
      <Button
        variant="outline"
        size="icon-sm"
        aria-label="逆时针旋转90度"
        @click="setRotation(modelValue.rotation - 90)"
      >
        <RotateCcw />
      </Button>
      <Button
        variant="outline"
        size="icon-sm"
        aria-label="顺时针旋转90度"
        @click="setRotation(modelValue.rotation + 90)"
      >
        <RotateCw />
      </Button>
      <Button
        :variant="modelValue.flipX ? 'default' : 'outline'"
        size="icon-sm"
        aria-label="水平翻转"
        :aria-pressed="modelValue.flipX"
        @click="update({ flipX: !modelValue.flipX })"
      >
        <FlipHorizontal2 />
      </Button>
      <Button
        :variant="modelValue.flipY ? 'default' : 'outline'"
        size="icon-sm"
        aria-label="垂直翻转"
        :aria-pressed="modelValue.flipY"
        @click="update({ flipY: !modelValue.flipY })"
      >
        <FlipVertical2 />
      </Button>
      <span class="crop-spacer" />
      <Button
        variant="ghost"
        @click="emit('reset')"
      >
        保留原边缘
      </Button>
    </div>
    <p class="crop-help">
      “保留原边缘”复位旋转、翻转、裁切，并将卡纸搭接设为 0。原始文件始终保留。
    </p>
  </div>
</template>

<style scoped>
.fine-art-crop { display: grid; gap: 14px; }
.crop-heading { display: flex; align-items: center; justify-content: space-between; }
h2 { font-size: 13px; font-weight: 600; }
.crop-heading label { display: flex; align-items: center; gap: 5px; font-size: 11px; color: var(--muted-foreground); }
input[type='checkbox'] { accent-color: var(--primary); }
.crop-help { color: var(--muted-foreground); font-size: 11px; line-height: 1.65; }
.crop-reference { display: flex; align-items: center; justify-content: center; min-height: 120px; border: 1px solid var(--border); border-radius: 6px; background: #141515; padding: 9px; }
.crop-stage { position: relative; overflow: hidden; background: #eee; touch-action: none; }
.crop-source { position: absolute; left: 50%; top: 50%; max-width: none; max-height: none; object-fit: fill; pointer-events: none; }
.crop-selection { position: absolute; border: 1px solid #fff; box-shadow: 0 0 0 500px #0008; cursor: grab; touch-action: none; }
.crop-selection:focus-visible { outline: 2px solid var(--primary); outline-offset: -3px; }
.crop-selection.dragging { cursor: grabbing; }
.crop-selection svg { display: block; width: 100%; height: 100%; pointer-events: none; }
.crop-selection path { stroke: #fff8; stroke-width: .008; fill: none; }
.crop-handle { position: absolute; width: 12px; height: 12px; background: #fff; border: 1px solid #333; border-radius: 1px; z-index: 2; touch-action: none; }
.nw { top: 0; left: 0; cursor: nwse-resize; }
.ne { top: 0; right: 0; cursor: nesw-resize; }
.sw { bottom: 0; left: 0; cursor: nesw-resize; }
.se { bottom: 0; right: 0; cursor: nwse-resize; }
.crop-resolution { display: flex; justify-content: space-between; color: var(--muted-foreground); font-size: 10px; font-variant-numeric: tabular-nums; margin-top: -8px; }
.crop-select-label { display: grid; gap: 6px; font-size: 11px; color: var(--muted-foreground); }
select { height: 33px; background: var(--background); border: 1px solid var(--input); border-radius: 5px; padding: 0 8px; color: var(--foreground); width: 100%; outline: none; }
select:focus-visible { border-color: var(--ring); }
.crop-actions { display: flex; align-items: center; gap: 6px; }
.crop-actions button[aria-pressed='true'] { box-shadow: inset 0 0 0 1px var(--primary); }
.crop-spacer { flex: 1; }
.crop-number-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.crop-divider { border-top: 1px solid var(--border); margin: 2px 0; }
.crop-angle { width: 100%; accent-color: var(--primary); }
</style>
