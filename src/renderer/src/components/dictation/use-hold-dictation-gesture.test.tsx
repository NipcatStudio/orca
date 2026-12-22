// @vitest-environment happy-dom

import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { GlobalSettings } from '../../../../shared/settings/global-settings-types'

vi.mock('@/lib/keyboard/shortcut-platform', () => ({ getShortcutPlatform: () => 'darwin' }))
vi.mock('@/lib/notifications/terminal-shortcut-capture-notification', () => ({
  showTerminalShortcutCaptureNotification: vi.fn()
}))
vi.mock('../terminal/workbench/terminal-workspace-model', () => ({
  getKeybindingContext: () => undefined
}))
vi.mock('@/lib/keyboard/app-keyboard-router', () => ({
  addAppKeyListener: (type: string, listener: EventListener) =>
    window.addEventListener(type, listener),
  removeAppKeyListener: (type: string, listener: EventListener) =>
    window.removeEventListener(type, listener)
}))

const { useHoldDictationGesture } = await import('./use-hold-dictation-gesture')

let now = 0
vi.spyOn(performance, 'now').mockImplementation(() => now)

afterEach(() => cleanup())

/** The Mac dictation key as main's hidutil mapping delivers it: F18, no modifiers. */
function press(type: 'keydown' | 'keyup', at: number, repeat = false): KeyboardEvent {
  now = at
  const event = new KeyboardEvent(type, { key: 'F18', code: 'F18', repeat, cancelable: true })
  window.dispatchEvent(event)
  return event
}

function mount(voice: NonNullable<GlobalSettings['voice']>) {
  let underway = false
  const startDictation = vi.fn(() => {
    underway = true
  })
  const stopDictation = vi.fn(() => {
    underway = false
  })
  renderHook(() =>
    useHoldDictationGesture({
      canStartDictation: () => !underway,
      isDictationUnderway: () => underway,
      keybindings: {},
      voice,
      terminalShortcutPolicy: undefined,
      startDictation,
      stopDictation
    })
  )
  return { startDictation, stopDictation }
}

it('Auto: an F18 tap starts dictation and the next tap stops it; a hold stops on release', () => {
  const tap = mount({
    enabled: true,
    dictationMode: 'toggle',
    dictationHoldToRecord: true
  } as never)
  expect(press('keydown', 0).defaultPrevented).toBe(true)
  press('keyup', 120)
  expect(tap.startDictation).toHaveBeenCalledTimes(1)
  expect(tap.stopDictation).not.toHaveBeenCalled()
  press('keydown', 2000)
  expect(tap.stopDictation).toHaveBeenCalledTimes(1)
  press('keyup', 2100)
  cleanup()

  const hold = mount({
    enabled: true,
    dictationMode: 'toggle',
    dictationHoldToRecord: true
  } as never)
  press('keydown', 0)
  // macOS auto-repeats a held F18 every ~83 ms: one dictation per press.
  for (let at = 500; at < 900; at += 83) {
    press('keydown', at, true)
  }
  expect(hold.startDictation).toHaveBeenCalledTimes(1)
  press('keyup', 900)
  expect(hold.stopDictation).toHaveBeenCalledTimes(1)
})

it('Hold: F18 records while held and stops on release, ignoring key repeat', () => {
  const hold = mount({ enabled: true, dictationMode: 'hold' } as never)
  press('keydown', 0)
  press('keydown', 500, true)
  press('keydown', 583, true)
  expect(hold.startDictation).toHaveBeenCalledTimes(1)
  expect(hold.stopDictation).not.toHaveBeenCalled()
  press('keyup', 600)
  expect(hold.stopDictation).toHaveBeenCalledTimes(1)
})
