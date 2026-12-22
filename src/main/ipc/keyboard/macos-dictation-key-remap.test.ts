import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: {}, BrowserWindow: {} }))
vi.mock('@orca/process-host', () => ({ runProcess: vi.fn() }))
vi.mock('@orca/process-host/isolated-detached-spawn', () => ({
  spawnDetachedWithoutInheritance: vi.fn()
}))

const {
  MAC_DICTATION_KEY_DST,
  MAC_DICTATION_KEY_SRC,
  createDictationKeyRemap,
  installMacDictationKeyRemap,
  parseUserKeyMapping,
  planDictationKeyRemap
} = await import('./macos-dictation-key-remap')

const CAPS_TO_ESC = {
  HIDKeyboardModifierMappingSrc: 0x700000039,
  HIDKeyboardModifierMappingDst: 0x700000029
}
const OURS = {
  HIDKeyboardModifierMappingSrc: MAC_DICTATION_KEY_SRC,
  HIDKeyboardModifierMappingDst: MAC_DICTATION_KEY_DST
}

/** hidutil as a fake: `--get` prints the plist form of what was last `--set`. */
function fakeHidutil(initial: (typeof OURS)[]) {
  let mappings = initial
  const writes: (typeof OURS)[][] = []
  const detached: string[][] = []
  let hold: Promise<void> | null = null
  let writing = false
  const print = (): string =>
    mappings.length === 0
      ? '(null)\n'
      : `(\n${mappings
          .map(
            (m) =>
              `        {\n        HIDKeyboardModifierMappingDst = ${m.HIDKeyboardModifierMappingDst};\n        HIDKeyboardModifierMappingSrc = ${m.HIDKeyboardModifierMappingSrc};\n    }`
          )
          .join(',\n')}\n)\n`
  return {
    runner: {
      run: async (args: readonly string[]) => {
        if (args[1] === '--set') {
          writing = true
          await hold
          writing = false
          mappings = JSON.parse(args[2]!).UserKeyMapping
          writes.push(mappings)
          return ''
        }
        return print()
      },
      launchDetached: (args: readonly string[]) => {
        detached.push([...args])
      }
    },
    holdWrites: () => {
      let release = (): void => {}
      hold = new Promise((resolve) => (release = resolve))
      return () => {
        hold = null
        release()
      }
    },
    mappings: () => mappings,
    writing: () => writing,
    writes,
    detached
  }
}

function memoryMarker(initial = false) {
  let present = initial
  return {
    read: async () => present,
    write: async (ours: boolean) => {
      present = ours
    },
    present: () => present
  }
}

describe('hidutil mapping plan', () => {
  it('parses hidutil output, decimal or hex, and (null)', () => {
    expect(parseUserKeyMapping('(null)')).toEqual([])
    expect(
      parseUserKeyMapping(
        '(\n {\n HIDKeyboardModifierMappingDst = 30064771113;\n HIDKeyboardModifierMappingSrc = 0x700000039;\n }\n)'
      )
    ).toEqual([CAPS_TO_ESC])
  })

  it('adds ours once beside the owner’s mappings and removes only ours', () => {
    const added = planDictationKeyRemap([CAPS_TO_ESC], true, false)
    expect(added).toEqual({ kind: 'set', mappings: [CAPS_TO_ESC, OURS], ours: true })
    expect(planDictationKeyRemap([CAPS_TO_ESC, OURS], true, true)).toEqual({
      kind: 'keep',
      ours: true
    })
    expect(planDictationKeyRemap([CAPS_TO_ESC, OURS], false, true)).toEqual({
      kind: 'set',
      mappings: [CAPS_TO_ESC],
      ours: false
    })
  })

  it('never touches a dictation-key mapping the owner made', () => {
    const theirs = {
      HIDKeyboardModifierMappingSrc: MAC_DICTATION_KEY_SRC,
      HIDKeyboardModifierMappingDst: 1
    }
    expect(planDictationKeyRemap([theirs], true, false)).toEqual({ kind: 'keep', ours: false })
    // Identical to ours but not marked as Orca's: theirs, so it stays.
    expect(planDictationKeyRemap([OURS], false, false)).toEqual({ kind: 'keep', ours: false })
  })
})

describe('focus-only remap', () => {
  it('maps while focused, restores on blur, and keeps the owner’s mapping', async () => {
    const hid = fakeHidutil([CAPS_TO_ESC])
    const marker = memoryMarker()
    let focused = true
    const remap = createDictationKeyRemap({ runner: hid.runner, marker, wanted: () => focused })
    await remap.start()
    expect(hid.mappings()).toEqual([CAPS_TO_ESC, OURS])
    expect(marker.present()).toBe(true)
    await remap.reconcile()
    expect(hid.writes).toHaveLength(1)

    focused = false
    await remap.reconcile()
    expect(hid.mappings()).toEqual([CAPS_TO_ESC])
    expect(marker.present()).toBe(false)
  })

  it('never lets a slow focus write outlive the blur that followed it', async () => {
    const hid = fakeHidutil([])
    let focused = false
    const remap = createDictationKeyRemap({
      runner: hid.runner,
      marker: memoryMarker(),
      wanted: () => focused
    })
    await remap.start()
    const release = hid.holdWrites()
    focused = true
    const focusPass = remap.reconcile()
    for (let tick = 0; tick < 50 && !hid.writing(); tick++) {
      await Promise.resolve()
    }
    expect(hid.writing()).toBe(true)
    focused = false
    void remap.reconcile()
    release()
    await focusPass
    expect(hid.mappings()).toEqual([])
  })

  it('cleans up a mapping a crashed run left, and launches the restore on exit', async () => {
    const hid = fakeHidutil([OURS])
    const remap = createDictationKeyRemap({
      runner: hid.runner,
      marker: memoryMarker(true),
      wanted: () => false
    })
    await remap.start()
    expect(hid.mappings()).toEqual([])

    const live = fakeHidutil([CAPS_TO_ESC])
    let focused = true
    const exiting = createDictationKeyRemap({
      runner: live.runner,
      marker: memoryMarker(),
      wanted: () => focused
    })
    await exiting.start()
    exiting.restoreOnExit()
    expect(live.detached).toEqual([
      ['property', '--set', JSON.stringify({ UserKeyMapping: [CAPS_TO_ESC] })]
    ])
  })

  it('does nothing off macOS', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      const onSettingsChanged = vi.fn()
      installMacDictationKeyRemap({
        dictationEnabled: () => true,
        onSettingsChanged,
        markerPath: 'unused'
      })
      expect(onSettingsChanged).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
  })
})
