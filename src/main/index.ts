import type { IpcMainInvokeEvent } from 'electron'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron'
import { cleanupFineArtCacheOwner } from './imaging/fine-art-cache'
import { registerFineArtHandlers } from './ipc/fine-art'
import { registerFineArtGearHandlers } from './ipc/fine-art-gear'
import { registerImageHandlers } from './ipc/images'
import { AssetRegistry } from './services/assets'
import { FineArtGearStore } from './services/fine-art-gear'
import { PresetStore } from './services/presets'
import { RenderJobs } from './services/render-jobs'
import { SupporterService } from './services/supporter'
import { createStore } from './store'

const isDev = process.env.NODE_ENV === 'development'
// CI has no window system. This explicit test switch does not affect normal launches.
const headlessTest = process.env.POLIFRAME_HEADLESS_TEST === '1'
app.setName('Poliframe Fine Art')
app.setPath('userData', path.join(app.getPath('appData'), 'Poliframe Fine Art'))
let store: Awaited<ReturnType<typeof createStore>>
let mainWindow: BrowserWindow
let cleaned = false
let supporter: SupporterService
const scratchRoot = process.env.POLIFRAME_SCRATCH_DIR
  ? path.resolve(process.env.POLIFRAME_SCRATCH_DIR)
  : path.join(app.getPath('userData'), 'FineArtCache')
const jobs = new RenderJobs()
const fineArtJobs = new RenderJobs(path.join(__dirname, 'imaging/fine-art-worker.js'), 600_000, threadId => cleanupFineArtCacheOwner(path.join(scratchRoot, 'sources'), { pid: process.pid, threadId }))
const assets = new AssetRegistry(scratchRoot, async (sourceFile, policy) => {
  await mkdir(scratchRoot, { recursive: true })
  const scratchDir = await mkdtemp(path.join(scratchRoot, 'poliframe-fa-import-'))
  try {
    return await fineArtJobs.request('import', { sourceFile, policy, cacheRoot: scratchRoot, scratchDir })
  }
  finally { await rm(scratchDir, { recursive: true, force: true }) }
})
const fineArtGear = new FineArtGearStore(path.join(app.getPath('userData'), 'FineArtGear'))
const presets = new PresetStore(path.join(app.getPath('userData'), 'Presets'), assets)
const resources = app.isPackaged
  ? path.join(process.resourcesPath, 'resources')
  : path.join(__dirname, '../../resources')
const rendererFile = path.join(__dirname, '../renderer/index.html')

function allowed(event: IpcMainInvokeEvent) {
  if (event.sender !== mainWindow?.webContents || event.senderFrame !== mainWindow.webContents.mainFrame)
    throw new Error('Untrusted application frame')
  const url = event.senderFrame.url
  if (isDev ? new URL(url).origin !== 'http://127.0.0.1:5173' : !url.startsWith('file://') || fileURLToPath(url) !== rendererFile)
    throw new Error('Untrusted application origin')
}
function handle(channel: string, fn: (...args: any[]) => unknown) {
  ipcMain.handle(channel, (event, ...args) => {
    allowed(event)
    return fn(...args)
  })
}
const fineArtHandlers = registerFineArtHandlers(handle, { getWindow: () => mainWindow, assets, jobs: fineArtJobs, resources, scratchRoot })
registerFineArtGearHandlers(handle, fineArtGear)
const legacyHandlers = registerImageHandlers(handle, { getWindow: () => mainWindow, assets, jobs, resources })
handle('presets:list', () => presets.list())
handle('presets:save', preset => presets.save(preset))
handle('presets:remove', id => presets.remove(id))
handle('app:info', () => ({ version: app.getVersion(), platform: process.platform }))
// Legacy API compatibility. No network request or supporter requirement is made by Fine Art.
handle('supporter:status', () => supporter.status())
handle('supporter:activate', key => supporter.activate(key))
handle('supporter:open', () => shell.openExternal('https://github.com/antonreshetov/poliframe'))
handle('notifications:ready', () => [])
handle('updates:check', () => {
  throw new Error('Fine Art alpha uses manual updates from its own source distribution.')
})
handle('updates:install', () => {
  throw new Error('Automatic upstream updates are disabled for this fork.')
})

function createWindow() {
  mainWindow = new BrowserWindow({
    show: !headlessTest,
    width: 1360,
    height: 920,
    ...store.app.get('bounds'),
    minWidth: 1024,
    minHeight: 700,
    title: 'Poliframe Fine Art',
    backgroundColor: '#e9e7e2',
    webPreferences: {
      offscreen: headlessTest,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', event => event.preventDefault())
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    const response = dialog.showMessageBoxSync(mainWindow, {
      type: 'question',
      buttons: ['取消关闭', '放弃修改并关闭'],
      defaultId: 0,
      cancelId: 0,
      title: '尚未保存工程',
      message: '装裱工程有未保存的修改。',
      detail: '选择取消可返回编辑器保存工程。原始照片不会被修改。',
    })
    if (response === 1)
      event.preventDefault()
  })
  mainWindow.on('close', () => store.app.set('bounds', mainWindow.getBounds()))
  if (isDev)
    void mainWindow.loadURL('http://127.0.0.1:5173')
  else
    void mainWindow.loadFile(rendererFile)
}

app.whenReady().then(async () => {
  store = await createStore()
  supporter = new SupporterService({ get: () => store.app.get('supporter'), set: value => store.app.set('supporter', value) })
  app.setAboutPanelOptions({
    applicationName: 'Poliframe Fine Art',
    applicationVersion: app.getVersion(),
    copyright: 'Poliframe © Anton Reshetov. Fine Art fork contributors. AGPL-3.0-only.',
    iconPath: path.join(resources, 'icon.png'),
  })
  createWindow()
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Poliframe Fine Art', submenu: [
      { role: 'about', label: '关于 Poliframe Fine Art' },
      { type: 'separator' },
      { role: 'quit', label: '退出' },
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { role: 'togglefullscreen' }] },
    { role: 'windowMenu' },
    { role: 'help', submenu: [{ label: 'Poliframe upstream / AGPL source', click: () => { void shell.openExternal('https://github.com/antonreshetov/poliframe') } }] },
  ]))
})
app.on('activate', () => {
  if (mainWindow && !mainWindow.isDestroyed())
    mainWindow.show()
  else if (store)
    createWindow()
})
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin')
    app.quit()
})
app.on('will-quit', (event) => {
  if (cleaned)
    return
  event.preventDefault()
  cleaned = true
  legacyHandlers.invalidateExports()
  void Promise.allSettled([
    fineArtHandlers.invalidateExports(),
    jobs.close(),
    fineArtJobs.close(),
    fineArtGear.close(),
    assets.metadata.close(),
    presets.close(),
  ]).then(() => app.quit())
})
