import type { FineArtGearApi, FineArtGearRemoveRequest, FineArtGearSaveRequest, FineArtGearSnapshot } from '../../shared/fine-art-gear'
import { ref } from 'vue'
import { emptyFineArtGearSnapshot } from '../../shared/fine-art-gear'

/** Library mutations never update a photograph; the explicit Apply action does. */
export function useFineArtGear(api: FineArtGearApi) {
  const snapshot = ref<FineArtGearSnapshot>(emptyFineArtGearSnapshot())
  const busy = ref(false)
  const ready = ref(false)
  const error = ref('')
  const notice = ref('')

  async function perform(action: () => Promise<FineArtGearSnapshot>, message = '') {
    if (busy.value)
      return null
    busy.value = true
    error.value = ''
    notice.value = ''
    try {
      const result = await action()
      snapshot.value = result
      ready.value = true
      notice.value = message
      return result
    }
    catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause)
      return null
    }
    finally {
      busy.value = false
    }
  }

  return {
    snapshot,
    busy,
    ready,
    error,
    notice,
    load: () => perform(() => api.list()),
    save: (request: FineArtGearSaveRequest) => perform(() => api.save(request), '器材已保存到本机，可供其他作品复用。'),
    remove: (request: FineArtGearRemoveRequest) => perform(() => api.remove(request), '已移除器材预设；工程中已有的摄影信息保持不变。'),
  }
}
