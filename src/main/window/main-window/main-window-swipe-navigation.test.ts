import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { HISTORY_SWIPE_AVAILABILITY_CHANNEL } from '../../../shared/history-swipe/history-swipe-gesture'
import { installMainWindowSwipeNavigation } from './main-window-swipe-navigation'

vi.mock('electron', () => ({ webContents: {}, systemPreferences: {} }))
vi.mock('../../browser/guest-lifecycle/manager/browser-manager', () => ({ browserManager: {} }))
vi.mock('../../browser/guest-lifecycle/input/macos-trackpad-lift', () => ({
  onMacTrackpadPhase: () => null
}))

it('keeps native swipes over the panel out of app and remote page history', async () => {
  vi.stubGlobal('process', { ...process, platform: 'darwin' })
  const sent: unknown[][] = []
  let hovered: unknown = { surface: 'bot-panel' }
  const frame = {}
  const host = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    mainFrame: frame,
    executeJavaScript: async () => hovered,
    send: (...args: unknown[]) => sent.push(args)
  })
  const window = Object.assign(new EventEmitter(), { webContents: host })
  try {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the event emitter supplies the window methods used by the installer.
    installMainWindowSwipeNavigation(window as unknown as Electron.BrowserWindow)
    host.emit('ipc-message', { senderFrame: frame }, HISTORY_SWIPE_AVAILABILITY_CHANNEL, {
      back: true,
      forward: false,
      botPanel: { back: false, forward: true }
    })
    window.emit('swipe', {}, 'left')
    window.emit('swipe', {}, 'right')
    hovered = null
    window.emit('swipe', {}, 'left')
    hovered = 'remote'
    window.emit('swipe', {}, 'right')
    await Promise.resolve()
    expect(sent).toEqual([
      ['ui:botPanelHistoryNavigate', 'forward'],
      ['ui:worktreeHistoryNavigate', 'back', 'swipe'],
      ['ui:browserHistoryNavigate', { browserPageId: 'remote', direction: 'forward' }]
    ])
  } finally {
    window.emit('closed')
    vi.unstubAllGlobals()
  }
})
