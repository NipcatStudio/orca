// The Mac's microphone/dictation key reaches Orca as F18 while an Orca window has focus (main remaps it
// with hidutil; see macos-dictation-key-remap), so F18 starts dictation beside whatever chord is bound,
// without a settings change. Keyboards without that key never send F18 unless they have one.
import type { KeybindingActionId, KeybindingInput } from './types'
import { keybindingMatchesInput } from './matching-input'

export const MAC_DICTATION_KEY = 'F18'

export function macDictationKeyMatches(
  actionId: KeybindingActionId,
  input: KeybindingInput,
  platform: NodeJS.Platform
): boolean {
  return (
    actionId === 'voice.dictation' &&
    platform === 'darwin' &&
    keybindingMatchesInput(MAC_DICTATION_KEY, input, platform)
  )
}
