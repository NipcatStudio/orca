import { AsyncLocalStorage } from 'node:async_hooks'
import {
  isNipcatBotFocusEnabled,
  NIPCAT_BOT_FOCUS_DEFAULT,
  type NipcatBotFocusSettings
} from '../../shared/nipcat-bot-focus'

export type NipcatFocusSnapshot = Readonly<{
  enabled: boolean
  epoch: number
}>

type SettingsSubscriber = (listener: (updates: Partial<NipcatBotFocusSettings>) => void) => unknown

export type NipcatBotFocusPolicy = {
  snapshot: () => NipcatFocusSnapshot
  isEnabled: () => boolean
  sync: (settings?: NipcatBotFocusSettings | null) => boolean
  onChange: (listener: (snapshot: NipcatFocusSnapshot) => void) => () => void
  attach: (
    readSettings: () => NipcatBotFocusSettings | undefined,
    subscribe?: SettingsSubscriber
  ) => () => void
}

const focusContext = new AsyncLocalStorage<NipcatFocusSnapshot>()

/** Runs an async or sync turn operation under a pinned focus snapshot so mid-turn toggles never tear. */
export function runWithNipcatBotFocus<T>(snapshot: NipcatFocusSnapshot, fn: () => T): T {
  return focusContext.run(snapshot, fn)
}

/** Returns the pinned focus snapshot for the active turn, or null outside a focus-scoped turn. */
export function currentNipcatBotFocusSnapshot(): NipcatFocusSnapshot | null {
  return focusContext.getStore() ?? null
}

/** Returns the active turn's focus flag, falling back when called directly outside a runtime turn. */
export function currentNipcatBotFocusEnabled(fallback = NIPCAT_BOT_FOCUS_DEFAULT): boolean {
  return focusContext.getStore()?.enabled ?? fallback
}

export function createNipcatBotFocusPolicy(
  initialEnabled = NIPCAT_BOT_FOCUS_DEFAULT
): NipcatBotFocusPolicy {
  let enabled = initialEnabled
  let epoch = 0
  let current: NipcatFocusSnapshot = Object.freeze({ enabled, epoch })
  const listeners = new Set<(snapshot: NipcatFocusSnapshot) => void>()
  let detach: (() => void) | null = null

  const sync = (settings?: NipcatBotFocusSettings | null): boolean => {
    const next = isNipcatBotFocusEnabled(settings)
    if (next === enabled) {
      return false
    }
    enabled = next
    epoch += 1
    current = Object.freeze({ enabled, epoch })
    for (const listener of listeners) {
      listener(current)
    }
    return true
  }

  return {
    snapshot: () => current,
    isEnabled: () => enabled,
    sync,
    onChange: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    attach: (readSettings, subscribe) => {
      detach?.()
      detach = null
      sync(readSettings())
      if (subscribe) {
        const unsub = subscribe(() => {
          sync(readSettings())
        })
        if (typeof unsub === 'function') {
          detach = () => {
            ;(unsub as () => void)()
          }
        }
      }
      return () => {
        detach?.()
        detach = null
      }
    }
  }
}

type RuntimePolicyEntry = {
  policy: NipcatBotFocusPolicy
  attached: boolean
}

const runtimePolicies = new WeakMap<object, RuntimePolicyEntry>()

export function getRuntimeNipcatBotFocusPolicy(
  runtime: object,
  readSettings?: () => NipcatBotFocusSettings | undefined,
  subscribe?: SettingsSubscriber
): NipcatBotFocusPolicy {
  let entry = runtimePolicies.get(runtime)
  if (!entry) {
    entry = {
      policy: createNipcatBotFocusPolicy(
        readSettings ? isNipcatBotFocusEnabled(readSettings()) : NIPCAT_BOT_FOCUS_DEFAULT
      ),
      attached: false
    }
    runtimePolicies.set(runtime, entry)
  }
  if (readSettings) {
    if (!entry.attached && subscribe) {
      entry.policy.attach(readSettings, subscribe)
      entry.attached = true
    } else {
      entry.policy.sync(readSettings())
    }
  }
  return entry.policy
}
