import { expect, it } from 'vitest'
import { keybindingMatchesAction } from './matching'
import { resolveWindowShortcutAction } from './window-shortcut-policy'

const F18 = { type: 'keyDown', key: 'F18', code: 'F18' }
const CMD_E = { type: 'keyDown', key: 'e', code: 'KeyE', meta: true }

it('answers the Mac dictation key (F18) beside the bound chord, on macOS only', () => {
  expect(keybindingMatchesAction('voice.dictation', F18, 'darwin')).toBe(true)
  expect(keybindingMatchesAction('voice.dictation', CMD_E, 'darwin')).toBe(true)
  expect(keybindingMatchesAction('voice.dictation', F18, 'win32')).toBe(false)
  expect(keybindingMatchesAction('voice.dictation', F18, 'linux')).toBe(false)
  // A modified F18 is some other chord.
  expect(keybindingMatchesAction('voice.dictation', { ...F18, shift: true }, 'darwin')).toBe(false)
  // F18 is no other action's.
  expect(keybindingMatchesAction('view.tasks', F18, 'darwin')).toBe(false)
})

it('keeps F18 when the owner rebinds dictation, and routes it as the dictation key press', () => {
  const custom = { 'voice.dictation': ['Ctrl+Shift+D'] }
  expect(keybindingMatchesAction('voice.dictation', F18, 'darwin', custom)).toBe(true)
  expect(keybindingMatchesAction('voice.dictation', CMD_E, 'darwin', custom)).toBe(false)
  expect(resolveWindowShortcutAction(F18, 'darwin')).toEqual({ type: 'dictationKeyDown' })
  expect(resolveWindowShortcutAction(F18, 'win32')).toBeNull()
})
