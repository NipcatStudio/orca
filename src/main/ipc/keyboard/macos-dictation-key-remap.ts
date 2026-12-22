// macOS sends its microphone/dictation key (Consumer 0x0C/0xCF) to Siri before any event tap sees it. While
// an Orca window has focus (and dictation is on), a hidutil user key mapping turns it into F18, which
// voice.dictation answers; the moment no Orca window has focus, or Orca quits, the mapping goes, so the key
// reaches Siri everywhere else. A marker file names the mapping as Orca's so a crash is cleaned up next launch.
import { app, BrowserWindow } from 'electron'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { runProcess } from '@orca/process-host'
import { spawnDetachedWithoutInheritance } from '@orca/process-host/isolated-detached-spawn'

const HIDUTIL = '/usr/bin/hidutil'
const HIDUTIL_TIMEOUT_MS = 2000
const HIDUTIL_MAX_OUTPUT_BYTES = 64 * 1024

/** Consumer page 0x0C, usage 0xCF (Voice Command): the key's HID id. */
export const MAC_DICTATION_KEY_SRC = 0xc000000cf
/** Keyboard page 0x07, usage 0x6D: F18. */
export const MAC_DICTATION_KEY_DST = 0x70000006d

export type HidKeyMapping = {
  HIDKeyboardModifierMappingSrc: number
  HIDKeyboardModifierMappingDst: number
}

const ORCA_MAPPING: HidKeyMapping = {
  HIDKeyboardModifierMappingSrc: MAC_DICTATION_KEY_SRC,
  HIDKeyboardModifierMappingDst: MAC_DICTATION_KEY_DST
}

function isOrcaMapping(mapping: HidKeyMapping): boolean {
  return (
    mapping.HIDKeyboardModifierMappingSrc === MAC_DICTATION_KEY_SRC &&
    mapping.HIDKeyboardModifierMappingDst === MAC_DICTATION_KEY_DST
  )
}

/** `hidutil property --get UserKeyMapping` prints `(null)` or a plist-style array of
 *  `{ HIDKeyboardModifierMappingDst = <n>; HIDKeyboardModifierMappingSrc = <n>; }` dictionaries. */
export function parseUserKeyMapping(output: string): HidKeyMapping[] {
  const mappings: HidKeyMapping[] = []
  for (const block of output.match(/\{[^{}]*\}/g) ?? []) {
    const src = /HIDKeyboardModifierMappingSrc\s*=\s*(0x[0-9a-f]+|\d+)/i.exec(block)?.[1]
    const dst = /HIDKeyboardModifierMappingDst\s*=\s*(0x[0-9a-f]+|\d+)/i.exec(block)?.[1]
    if (src !== undefined && dst !== undefined) {
      mappings.push({
        HIDKeyboardModifierMappingSrc: Number(src),
        HIDKeyboardModifierMappingDst: Number(dst)
      })
    }
  }
  return mappings
}

function setArgs(mappings: readonly HidKeyMapping[]): string[] {
  return ['property', '--set', JSON.stringify({ UserKeyMapping: mappings })]
}

const GET_ARGS = ['property', '--get', 'UserKeyMapping']

export type DictationKeyRemapPlan =
  | { kind: 'keep'; ours: boolean }
  | { kind: 'set'; mappings: HidKeyMapping[]; ours: boolean }

/**
 * What to write for the wanted state. Every mapping the owner made stays. Ours is added once; a mapping
 * the owner already gives the key (to F18 or anything else) is theirs, so it is never written over or
 * taken away. `ours` says whether Orca owns the dictation entry afterwards.
 */
export function planDictationKeyRemap(
  current: readonly HidKeyMapping[],
  want: boolean,
  oursBefore: boolean
): DictationKeyRemapPlan {
  const present = current.some(isOrcaMapping)
  if (want) {
    if (present) {
      return { kind: 'keep', ours: oursBefore }
    }
    if (
      current.some((mapping) => mapping.HIDKeyboardModifierMappingSrc === MAC_DICTATION_KEY_SRC)
    ) {
      return { kind: 'keep', ours: false }
    }
    return { kind: 'set', mappings: [...current, ORCA_MAPPING], ours: true }
  }
  if (!present || !oursBefore) {
    return { kind: 'keep', ours: false }
  }
  return {
    kind: 'set',
    mappings: current.filter((mapping) => !isOrcaMapping(mapping)),
    ours: false
  }
}

export type HidutilRunner = {
  run: (args: readonly string[]) => Promise<string>
  /** Exit and signal paths cannot wait: the write is launched and outlives Orca. */
  launchDetached: (args: readonly string[]) => void
}

export type DictationKeyRemapMarker = {
  read: () => Promise<boolean>
  write: (ours: boolean) => Promise<void>
}

/**
 * One hidutil read/write at a time. The wanted state is read again after every hidutil answer and
 * after every write, so a slow focus write can never land after the blur that followed it.
 */
export function createDictationKeyRemap({
  runner,
  marker,
  wanted,
  log = (message, error) => console.warn(`[dictation-key] ${message}`, error ?? '')
}: {
  runner: HidutilRunner
  marker: DictationKeyRemapMarker
  wanted: () => boolean
  log?: (message: string, error?: unknown) => void
}) {
  let ours = false
  let started = false
  let stopped = false
  let running: Promise<void> | null = null
  let dirty = false
  // The system's mapping minus ours, as last read: what an exit that can't wait writes back.
  let withoutOurs: HidKeyMapping[] | null = null

  const want = (): boolean => started && !stopped && wanted()

  const setOurs = async (next: boolean): Promise<void> => {
    if (next !== ours) {
      ours = next
      await marker.write(next)
    }
  }

  const pass = async (): Promise<void> => {
    const wanting = want()
    const current = parseUserKeyMapping(await runner.run(GET_ARGS))
    withoutOurs = current.filter((mapping) => !isOrcaMapping(mapping))
    if (want() !== wanting) {
      dirty = true
      return
    }
    const plan = planDictationKeyRemap(current, wanting, ours)
    if (plan.kind === 'set') {
      // Marked before the add, so a crash between the two still cleans up next launch.
      if (plan.ours) {
        await setOurs(true)
      }
      await runner.run(setArgs(plan.mappings))
    }
    await setOurs(plan.ours)
    if (want() !== wanting) {
      dirty = true
    }
  }

  const reconcile = (): Promise<void> => {
    if (running) {
      dirty = true
      return running
    }
    running = (async () => {
      try {
        do {
          dirty = false
          await pass().catch((error: unknown) => log('hidutil failed', error))
        } while (dirty)
      } finally {
        running = null
      }
    })()
    return running
  }

  return {
    /** Reads the marker (a mapping a crashed run left is Orca's to remove), then reconciles. */
    start: async (): Promise<void> => {
      ours = await marker.read().catch(() => false)
      started = true
      await reconcile()
    },
    reconcile,
    /** Quit: nothing wants the mapping any more; resolves once it is gone. */
    restore: (): Promise<void> => {
      stopped = true
      return reconcile()
    },
    /** Exit and signals: launches the write that takes ours out, without waiting. */
    restoreOnExit: (): void => {
      stopped = true
      if (!ours || !withoutOurs) {
        return
      }
      try {
        runner.launchDetached(setArgs(withoutOurs))
      } catch (error) {
        log('hidutil restore failed', error)
      }
    }
  }
}

function hidutilRunner(): HidutilRunner {
  return {
    run: async (args) => {
      const result = await runProcess({
        program: HIDUTIL,
        args,
        timeoutMs: HIDUTIL_TIMEOUT_MS,
        maxOutputBytes: HIDUTIL_MAX_OUTPUT_BYTES
      })
      if (result.timedOut || result.code !== 0) {
        throw new Error(`hidutil exited ${result.timedOut ? 'on timeout' : result.code}`)
      }
      return result.stdout
    },
    launchDetached: (args) => {
      const child = spawnDetachedWithoutInheritance({ program: HIDUTIL, args })
      child.on('error', () => {})
      child.unref()
    }
  }
}

function fileMarker(path: string): DictationKeyRemapMarker {
  return {
    read: () =>
      readFile(path).then(
        () => true,
        () => false
      ),
    write: async (ours) => {
      try {
        await (ours
          ? writeFile(path, `${MAC_DICTATION_KEY_SRC}->${MAC_DICTATION_KEY_DST}\n`)
          : rm(path, { force: true }))
      } catch (error) {
        console.warn('[dictation-key] could not write marker', error)
      }
    }
  }
}

let installed: ReturnType<typeof createDictationKeyRemap> | null = null

const RESTORE_SIGNALS = ['SIGINT', 'SIGTERM'] as const

/** macOS only: keeps the mapping exactly while a focused Orca window can use it. */
export function installMacDictationKeyRemap({
  dictationEnabled,
  onSettingsChanged,
  markerPath
}: {
  dictationEnabled: () => boolean
  onSettingsChanged: (listener: (updates: object) => void) => void
  markerPath: string
}): void {
  if (process.platform !== 'darwin' || installed) {
    return
  }
  const remap = createDictationKeyRemap({
    runner: hidutilRunner(),
    marker: fileMarker(markerPath),
    wanted: () => dictationEnabled() && BrowserWindow.getFocusedWindow() !== null
  })
  installed = remap
  // After the event: moving between two Orca windows blurs one before focusing the other.
  const kick = (): void => {
    setImmediate(() => void remap.reconcile())
  }
  const watchWindow = (window: BrowserWindow): void => {
    window.on('hide', kick)
    window.on('minimize', kick)
    window.on('closed', kick)
  }
  app.on('browser-window-focus', kick)
  app.on('browser-window-blur', kick)
  app.on('did-become-active', kick)
  app.on('did-resign-active', kick)
  app.on('browser-window-created', (_event, window) => watchWindow(window))
  BrowserWindow.getAllWindows().forEach(watchWindow)
  onSettingsChanged((updates) => {
    if ('voice' in updates) {
      kick()
    }
  })
  process.once('exit', () => remap.restoreOnExit())
  for (const signal of RESTORE_SIGNALS) {
    process.once(signal, () => {
      remap.restoreOnExit()
      // Ours was the only handler: let the signal end the process as it would have.
      if (process.listenerCount(signal) === 0) {
        process.kill(process.pid, signal)
      }
    })
  }
  void remap.start()
}

/** Quit teardown: takes the mapping out and resolves once it is gone (a no-op when never installed). */
export function restoreMacDictationKeyRemap(): Promise<void> {
  return installed?.restore() ?? Promise.resolve()
}
