import type { FineArtGearStore } from '../services/fine-art-gear'

/** The application supplies its existing trusted-frame IPC wrapper. */
export function registerFineArtGearHandlers(
  handle: (channel: string, fn: (...args: any[]) => unknown) => void,
  store: FineArtGearStore,
) {
  handle('fine-art:gear:list', () => store.list())
  handle('fine-art:gear:save', (request: unknown) => store.save(request))
  handle('fine-art:gear:remove', (request: unknown) => store.remove(request))
}
