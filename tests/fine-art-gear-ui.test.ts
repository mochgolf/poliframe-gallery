// @vitest-environment happy-dom
import type { AppApi } from '../src/shared/contracts'
import type { FineArtMetadata } from '../src/shared/fine-art'
import type { FineArtGearRemoveRequest, FineArtGearSaveRequest, FineArtGearSnapshot } from '../src/shared/fine-art-gear'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import FineArtGearPanel from '../src/renderer/components/editor/FineArtGearPanel.vue'
import { defaultFineArtDocument } from '../src/shared/fine-art'
import { emptyFineArtGearSnapshot, validateFineArtGearDraft } from '../src/shared/fine-art-gear'

const cleanups: Array<() => void> = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(cleanup => cleanup())
  Reflect.deleteProperty(window, 'poliframe')
})

async function setup() {
  let state = emptyFineArtGearSnapshot()
  const api = {
    list: vi.fn(async () => structuredClone(state)),
    save: vi.fn(async (request: FineArtGearSaveRequest) => {
      const settings = validateFineArtGearDraft(request.settings)
      const previous = state.presets.find(item => item.id === request.id)
      if (request.id && previous?.revision !== request.expectedRevision)
        throw new Error('此器材已被修改，请重新选择。')
      const saved = { id: request.id ?? `custom-${randomUUID()}`, revision: (previous?.revision ?? 0) + 1, source: 'custom' as const, settings }
      state = { ...state, revision: state.revision + 1, presets: [...state.presets.filter(item => item.id !== saved.id), saved] }
      return structuredClone(state)
    }),
    remove: vi.fn(async (request: FineArtGearRemoveRequest) => {
      state = { ...state, revision: state.revision + 1, presets: state.presets.filter(item => item.id !== request.id) }
      return structuredClone(state)
    }),
  }
  Object.defineProperty(window, 'poliframe', { configurable: true, value: { fineArt: { gear: api } } as unknown as AppApi })
  const metadata = ref<FineArtMetadata>({ ...defaultFineArtDocument().metadata, camera: '原相机', lens: '原镜头', format: '617', aperture: 'f/32', shutter: '1/8 s', iso: '100', notes: '作品说明' })
  const emitted: FineArtMetadata[] = []
  const container = document.createElement('div')
  document.body.append(container)
  const app = createApp({ render: () => h(FineArtGearPanel, {
    metadata: metadata.value,
    onApply(value) {
      emitted.push(value)
      metadata.value = value
    },
  }) })
  app.mount(container)
  cleanups.push(() => {
    app.unmount()
    container.remove()
  })
  const button = (text: string) => {
    const found = [...container.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.trim() === text)
    expect(found, `button ${text}`).toBeTruthy()
    return found!
  }
  const field = (label: string) => {
    const found = [...container.querySelectorAll('label')].find(node => node.textContent?.trim().startsWith(label))
    expect(found, `field ${label}`).toBeTruthy()
    return found!.querySelector<HTMLInputElement | HTMLTextAreaElement>('input,textarea')!
  }
  async function fill(label: string, text: string) {
    const input = field(label)
    input.value = text
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
  }
  async function choose(id: string) {
    const select = container.querySelector('select')!
    select.value = id
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
  }
  async function click(text: string) {
    button(text).click()
    await nextTick()
  }
  await vi.waitFor(() => expect(button('保存为我的预设').disabled).toBe(false))
  return {
    container,
    metadata,
    emitted,
    api,
    button,
    field,
    fill,
    choose,
    click,
    remote: () => state,
    setRemote: (snapshot: FineArtGearSnapshot) => {
      state = snapshot
    },
  }
}

it('keeps manual metadata until explicit Apply and independently applies camera or lens fields', async () => {
  const ui = await setup()
  const original = { ...ui.metadata.value }
  await ui.choose('builtin:sigma-fp-l')
  expect(ui.metadata.value).toEqual(original)
  await ui.fill('相机名称', '我的 SIGMA fp L')
  await ui.click('应用到摄影信息')
  expect(ui.metadata.value).toEqual({ ...original, camera: '我的 SIGMA fp L' })
  await ui.click('镜头')
  await ui.choose('builtin:large-format-lens')
  await ui.fill('镜头名称', '实际镜头型号')
  await ui.fill('焦距', '300 mm')
  await ui.fill('最大光圈', 'f/5.6')
  ;(ui.field('镜头说明附带焦距') as HTMLInputElement).click()
  ;(ui.field('附带最大光圈') as HTMLInputElement).click()
  await nextTick()
  await ui.click('应用到摄影信息')
  expect(ui.metadata.value).toEqual({ ...original, camera: '我的 SIGMA fp L', lens: '实际镜头型号 · 300 mm · f/5.6' })
  expect(ui.api.save).not.toHaveBeenCalled()
})

it('only replaces format when selected, retaining actual exposure and independent library notes', async () => {
  const ui = await setup()
  const original = { ...ui.metadata.value }
  await ui.choose('builtin:large-format-8x10')
  ;(ui.field('写入相机名称') as HTMLInputElement).click()
  ;(ui.field('同时写入画幅') as HTMLInputElement).click()
  await ui.fill('器材备注', '这条私人器材笔记不进入照片')
  await ui.click('应用到摄影信息')
  expect(ui.metadata.value).toEqual({ ...original, format: '8×10 英寸' })
})

it('saves custom copies, updates their own version, and deletes without rewriting the photograph', async () => {
  const ui = await setup()
  const original = { ...ui.metadata.value }
  await ui.choose('builtin:sigma-fp-l')
  await ui.fill('预设名称', '我的轻便相机')
  await ui.click('保存为我的预设')
  await vi.waitFor(() => expect(ui.button('更新预设')).toBeTruthy())
  expect(ui.api.save.mock.calls[0]![0].id).toBeUndefined()
  const saved = ui.remote().presets.find(item => item.source === 'custom')!
  await ui.fill('相机名称', 'SIGMA fp L · 我的机身')
  await ui.click('更新预设')
  await vi.waitFor(() => expect(ui.api.save).toHaveBeenCalledTimes(2))
  expect(ui.api.save.mock.calls[1]![0]).toMatchObject({ id: saved.id, expectedRevision: 1 })
  await vi.waitFor(() => expect(ui.remote().presets.find(item => item.id === saved.id)?.revision).toBe(2))
  await ui.click('删除')
  expect(ui.api.remove).not.toHaveBeenCalled()
  await ui.click('确认删除')
  await vi.waitFor(() => expect(ui.api.remove).toHaveBeenCalledWith({ id: saved.id, expectedRevision: 2 }))
  expect(ui.metadata.value).toEqual(original)
  expect(ui.emitted).toHaveLength(0)
})

it('keeps an edited draft and the project unchanged when saving fails', async () => {
  const ui = await setup()
  await ui.choose('builtin:gfx100-ii')
  await ui.fill('预设名称', '重复名称')
  await ui.fill('相机名称', '用户编辑的 GFX100 II')
  const before = { ...ui.metadata.value }
  ui.api.save.mockRejectedValueOnce(new Error('同类器材已有相同名称'))
  await ui.click('保存为我的预设')
  await vi.waitFor(() => expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain('相同名称'))
  expect(ui.field('预设名称').value).toBe('重复名称')
  expect(ui.field('相机名称').value).toBe('用户编辑的 GFX100 II')
  expect(ui.metadata.value).toEqual(before)
})

it('does not silently adopt a newer revision after refresh while an old custom draft is edited', async () => {
  const ui = await setup()
  await ui.choose('builtin:sigma-fp-l')
  await ui.click('保存为我的预设')
  await vi.waitFor(() => expect(ui.button('更新预设')).toBeTruthy())
  const saved = ui.remote().presets.find(item => item.source === 'custom')!
  await ui.fill('相机名称', '尚未保存的本地编辑')
  const changed = structuredClone(ui.remote())
  changed.presets.find(item => item.id === saved.id)!.revision = 2
  changed.presets.find(item => item.id === saved.id)!.settings.displayName = '其他窗口已保存的编辑'
  ui.setRemote(changed)
  await ui.click('刷新')
  await vi.waitFor(() => expect(ui.api.list).toHaveBeenCalledTimes(2))
  await vi.waitFor(() => expect(ui.button('更新预设').disabled).toBe(false))
  await ui.click('更新预设')
  await vi.waitFor(() => expect(ui.api.save).toHaveBeenCalledTimes(2))
  expect(ui.api.save.mock.calls[1]![0].expectedRevision).toBe(1)
  await vi.waitFor(() => expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain('已被修改'))
  expect(ui.field('相机名称').value).toBe('尚未保存的本地编辑')
})
