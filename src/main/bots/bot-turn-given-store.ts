import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { writeFileAtomically } from '../filesystem/atomic-file-publication'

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
  read: () => string | null
  write: (content: string) => Promise<void> | void
}

export type BotTurnGivenStore = {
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
    read: () => {
      try {
        return readFileSync(resolvePath(), 'utf8')
      } catch {
        return null
      }
    },
    write: (content) => writeFileAtomically(resolvePath(), content)
  }
}

export function createBotTurnGivenStore(io: BotTurnGivenStoreIo): BotTurnGivenStore {
  let loaded: Map<string, PersistedBotTurnGiven> | null = null
  let writing: Promise<void> = Promise.resolve()

  const ensureLoaded = (): Map<string, PersistedBotTurnGiven> => {
    if (loaded) {
      return loaded
    }
    loaded = new Map()
    const raw = io.read()
    if (!raw) {
      return loaded
    }
    try {
      const parsed = FileSchema.safeParse(JSON.parse(raw))
      if (parsed.success) {
        const entries = Object.entries(parsed.data.sessions).toSorted(
          (a, b) => a[1].updatedAt - b[1].updatedAt
        )
        for (const [id, value] of entries.slice(-MAX_PERSISTED_SESSIONS)) {
          loaded.set(id, value)
        }
      }
    } catch {
      // Corrupt state falls back cleanly to fresh memory tracking.
    }
    return loaded
  }

  const persist = (): void => {
    const snapshot = JSON.stringify({ sessions: Object.fromEntries(ensureLoaded()) })
    writing = writing
      .then(() => io.write(snapshot))
      .catch((error: unknown) => {
        console.warn('[bots] could not persist turn given hashes', error)
      })
  }

  return {
    get: (sessionId) => ensureLoaded().get(sessionId),
    set: (sessionId, entry) => {
      const map = ensureLoaded()
      const prev = map.get(sessionId)
      const next: PersistedBotTurnGiven = {
        soulHash: entry.soulHash,
        memoryHash: entry.memoryHash,
        rulesHash: entry.rulesHash,
        ...(entry.memoryText !== undefined ? { memoryText: entry.memoryText } : {}),
        updatedAt: entry.updatedAt ?? Date.now()
      }
      if (
        prev &&
        prev.soulHash === next.soulHash &&
        prev.memoryHash === next.memoryHash &&
        prev.rulesHash === next.rulesHash &&
        prev.memoryText === next.memoryText
      ) {
        return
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
      persist()
    },
    delete: (sessionId) => {
      if (ensureLoaded().delete(sessionId)) {
        persist()
      }
    },
    flush: () => writing
  }
}
