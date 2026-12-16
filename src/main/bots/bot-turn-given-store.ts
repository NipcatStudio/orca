import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { renameWithWindowsRetry } from '../filesystem/windows-rename-retry'

const MAX_PERSISTED_SESSIONS = 1_000

const EntrySchema = lazyZodSchema(() =>
  z.object({
    soulHash: z.string().nullable(),
    memoryHash: z.string().nullable(),
    rulesHash: z.string().nullable(),
    memoryText: z.string().nullable().optional(),
    updatedAt: z.number()
  })
)

const FileSchema = lazyZodSchema(() =>
  z.object({
    sessions: z.record(z.string(), EntrySchema)
  })
)

export type PersistedBotTurnGiven = z.infer<typeof EntrySchema>

export type BotTurnGivenStoreIo = {
  read: () => Promise<string | null> | string | null
  write: (content: string) => Promise<void> | void
}

export type BotTurnGivenStore = {
  load: () => Promise<void>
  get: (sessionId: string) => PersistedBotTurnGiven | undefined
  set: (
    sessionId: string,
    entry: Omit<PersistedBotTurnGiven, 'updatedAt'> & { updatedAt?: number }
  ) => void
  delete: (sessionId: string) => void
  flush: () => Promise<void>
}

export function botTurnGivenStoreFile(userDataPath: string): string {
  return join(userDataPath, 'bot-turn-given.json')
}

export function createBotTurnGivenFileIo(resolvePath: () => string): BotTurnGivenStoreIo {
  return {
    read: async () => {
      try {
        return await readFile(resolvePath(), 'utf8')
      } catch {
        return null
      }
    },
    write: async (content) => {
      const target = resolvePath()
      await mkdir(dirname(target), { recursive: true })
      const temp = `${target}.${process.pid}.${randomUUID()}.tmp`
      try {
        await writeFile(temp, content, { encoding: 'utf8', mode: 0o600 })
        await renameWithWindowsRetry(temp, target)
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {})
        throw error
      }
    }
  }
}

type PendingMutation =
  | { kind: 'set'; sessionId: string; entry: PersistedBotTurnGiven }
  | { kind: 'delete'; sessionId: string }

function parsePersistedMap(raw: string | null): Map<string, PersistedBotTurnGiven> {
  const map = new Map<string, PersistedBotTurnGiven>()
  if (!raw) {
    return map
  }
  try {
    const parsed = FileSchema.safeParse(JSON.parse(raw))
    if (parsed.success) {
      const entries = Object.entries(parsed.data.sessions).toSorted(
        (a, b) => a[1].updatedAt - b[1].updatedAt
      )
      for (const [id, value] of entries.slice(-MAX_PERSISTED_SESSIONS)) {
        map.set(id, value)
      }
    }
  } catch {
    // Corrupt state falls back cleanly to fresh memory tracking.
  }
  return map
}

function applyEntryToMap(
  map: Map<string, PersistedBotTurnGiven>,
  sessionId: string,
  next: PersistedBotTurnGiven
): boolean {
  const prev = map.get(sessionId)
  if (
    prev &&
    prev.soulHash === next.soulHash &&
    prev.memoryHash === next.memoryHash &&
    prev.rulesHash === next.rulesHash &&
    prev.memoryText === next.memoryText
  ) {
    return false
  }
  map.delete(sessionId)
  map.set(sessionId, next)
  while (map.size > MAX_PERSISTED_SESSIONS) {
    const oldest = map.keys().next().value
    if (oldest === undefined) {
      break
    }
    map.delete(oldest)
  }
  return true
}

export function createBotTurnGivenStore(io: BotTurnGivenStoreIo): BotTurnGivenStore {
  let loaded: Map<string, PersistedBotTurnGiven> | null = null
  let loading: Promise<Map<string, PersistedBotTurnGiven>> | null = null
  const pendingOps: PendingMutation[] = []
  const staged = new Map<string, PersistedBotTurnGiven | null>()
  let dirtyWhileLoading = false
  let writing: Promise<void> = Promise.resolve()

  const persistLoaded = (map: Map<string, PersistedBotTurnGiven>): void => {
    const snapshot = JSON.stringify({ sessions: Object.fromEntries(map) })
    writing = writing
      .then(() => io.write(snapshot))
      .catch((error: unknown) => {
        console.warn('[bots] could not persist turn given hashes', error)
      })
  }

  const finalizeLoad = (raw: string | null): Map<string, PersistedBotTurnGiven> => {
    const map = parsePersistedMap(raw)
    let mutated = false
    for (const op of pendingOps.splice(0)) {
      const changed =
        op.kind === 'set' ? applyEntryToMap(map, op.sessionId, op.entry) : map.delete(op.sessionId)
      mutated = changed || mutated
    }
    staged.clear()
    loaded = map
    const shouldPersist = dirtyWhileLoading && mutated
    dirtyWhileLoading = false
    if (shouldPersist) {
      persistLoaded(map)
    }
    return map
  }

  const ensureLoaded = (): Promise<Map<string, PersistedBotTurnGiven>> => {
    if (loaded) {
      return Promise.resolve(loaded)
    }
    if (!loading) {
      let rawOrPromise: Promise<string | null> | string | null
      try {
        rawOrPromise = io.read()
      } catch {
        rawOrPromise = null
      }
      if (rawOrPromise === null || typeof rawOrPromise === 'string') {
        return Promise.resolve(finalizeLoad(rawOrPromise))
      }
      loading = rawOrPromise.catch(() => null).then((raw) => finalizeLoad(raw))
    }
    return loading
  }

  const readLoaded = (sessionId: string): PersistedBotTurnGiven | undefined =>
    loaded?.get(sessionId)

  return {
    load: async () => {
      await ensureLoaded()
    },
    get: (sessionId) => {
      if (loaded) {
        return loaded.get(sessionId)
      }
      if (staged.has(sessionId)) {
        return staged.get(sessionId) ?? undefined
      }
      void ensureLoaded()
      return readLoaded(sessionId)
    },
    set: (sessionId, entry) => {
      const next: PersistedBotTurnGiven = {
        soulHash: entry.soulHash,
        memoryHash: entry.memoryHash,
        rulesHash: entry.rulesHash,
        ...(entry.memoryText !== undefined ? { memoryText: entry.memoryText } : {}),
        updatedAt: entry.updatedAt ?? Date.now()
      }
      if (!loaded) {
        void ensureLoaded()
      }
      if (loaded) {
        if (applyEntryToMap(loaded, sessionId, next)) {
          persistLoaded(loaded)
        }
        return
      }
      pendingOps.push({ kind: 'set', sessionId, entry: next })
      staged.set(sessionId, next)
      dirtyWhileLoading = true
    },
    delete: (sessionId) => {
      if (!loaded) {
        void ensureLoaded()
      }
      if (loaded) {
        if (loaded.delete(sessionId)) {
          persistLoaded(loaded)
        }
        return
      }
      pendingOps.push({ kind: 'delete', sessionId })
      staged.set(sessionId, null)
      dirtyWhileLoading = true
    },
    flush: async () => {
      await ensureLoaded()
      await writing
    }
  }
}
