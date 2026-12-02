<script setup lang="ts">
const props = withDefaults(defineProps<{
  label: string
  modelValue: number
  min?: number
  max?: number
  step?: number
  suffix?: string
  disabled?: boolean
}>(), { step: 0.1 })

const emit = defineEmits<{ 'update:modelValue': [value: number] }>()

function change(event: Event) {
  const input = event.target as HTMLInputElement
  const parsed = input.valueAsNumber
  if (!Number.isFinite(parsed)) {
    input.value = String(props.modelValue)
    return
  }
  const value = Math.min(props.max ?? Infinity, Math.max(props.min ?? -Infinity, parsed))
  emit('update:modelValue', value)
  input.value = String(value)
}
</script>

<template>
  <label class="fine-art-number">
    <span>{{ label }}</span>
    <span class="fine-art-number-input">
      <input
        type="number"
        :aria-label="label"
        :value="Number(modelValue.toFixed(3))"
        :min="min"
        :max="max"
        :step="step"
        :disabled="disabled"
        @change="change"
      >
      <span v-if="suffix">{{ suffix }}</span>
    </span>
  </label>
</template>

<style scoped>
.fine-art-number { display: grid; gap: 6px; min-width: 0; color: var(--muted-foreground); font-size: 11px; }
.fine-art-number-input { display: flex; align-items: center; height: 32px; border: 1px solid var(--input); border-radius: 5px; background: var(--background); }
.fine-art-number-input:focus-within { border-color: var(--ring); }
input { width: 100%; min-width: 0; height: 100%; padding: 0 8px; color: var(--foreground); font-size: 12px; font-variant-numeric: tabular-nums; outline: none; }
input:disabled { opacity: .5; }
.fine-art-number-input > span { padding-right: 8px; white-space: nowrap; font-size: 10px; }
</style>
