// @orca-isolated-worker -- Suite hooks own the temporary SQL worker bundle.
import { agentSessionConversationView } from '#shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import type { AgentSessionRecord } from '#shared/agent-session/lifecycle/agent-session-record'
import { journalSqlReaderPath } from '../native-chat/agent-session-journal/sql-writer/journal-sql-worker-bundle.test-fixture'
import { setJournalStandaloneReaderWorkerPathForTests } from '../native-chat/agent-session-journal/journal-sql-automation-reads'
import { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { createStructuredAgentSessionLogger } from '../native-chat/agent-session-wire/host/structured-agent-session-logger'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionAdapter } from '../native-chat/agent-session-wire/providers/structured-agent-session-adapter'
import { NO_STRUCTURED_AGENTS } from '../native-chat/agent-session-wire/providers/testing/structured-agent-session-adapter-router.test-fixture'
import type { StructuredAgentSessionCloseWork } from '../native-chat/agent-session-wire/termination/structured-agent-session-close-work'
import {
  closeTestAgentSessionDatabase,
  openTestAgentSessionDatabase,
  openTestAgentSessionRecordStore
} from '../runtime/agent-session/records/agent-session-record-store-test-harness'

const testRolloverAdapter = {
  open: async () => {
    throw new Error('rollover test adapter does not open processes')
  },
  acquire: async () => {
    throw new Error('rollover test adapter does not spawn processes')
  },
  dispatch: async () => {
    throw new Error('rollover test adapter does not dispatch turns')
  },
  answerPrompt: async () => undefined,
  setOption: async () => undefined,
  cancelTurn: async () => ({ cancelled: false })
} satisfies StructuredAgentSessionAdapter

export type RolloverTestHostConfig = {
  stateDir: string
  records: ReadonlyMap<
    string,
    {
      record: AgentSessionRecord
      view: ReturnType<typeof agentSessionConversationView>
    }
  >
  visibleSessionIds: () => string[]
  backgroundSessionIds?: ReadonlySet<string>
  isRetiredTab?: (sessionId: string) => boolean
  isVisibleTab?: (sessionId: string) => boolean
  isBusy?: (sessionId: string) => boolean
  currentWorkBusy?: (sessionId: string) => boolean
  coldCurrentWork?: (sessionId: string) => boolean
  rejectCurrentWork?: (sessionId: string) => boolean
  useRealClose?: boolean
  unreadableRecordFor?: (sessionId: string) => boolean
  throwOnGetRecordFor?: (sessionId: string) => boolean
  beforeAdmitClose?: (sessionId: string) => void
  onCloseRecorded?: (sessionId: string, guarded: boolean) => void
  onTabHidden?: (sessionId: string) => void
  onSend?: (sessionId: string) => void
}

export function installStandaloneJournalReaderForTests(): () => void {
  setJournalStandaloneReaderWorkerPathForTests(journalSqlReaderPath())
  return () => {
    setJournalStandaloneReaderWorkerPathForTests(undefined)
  }
}

export async function createRolloverTestHost(config: RolloverTestHostConfig) {
  setJournalStandaloneReaderWorkerPathForTests(journalSqlReaderPath())
  const journalDatabase = await openTestAgentSessionDatabase(config.stateDir)
  const store = await openTestAgentSessionRecordStore(config.stateDir)
  const warnings: { message: string; meta?: Record<string, unknown> }[] = []
  const logger = {
    ...createStructuredAgentSessionLogger(),
    warn: (message: string, meta?: Record<string, unknown>) => {
      warnings.push({ message, meta })
    }
  }
  const host = new StructuredAgentSessionHost({
    agents: NO_STRUCTURED_AGENTS,
    logger,
    store,
    adapter: testRolloverAdapter,
    journalDatabase,
    checkpointFolder: () => null,
    claimKeyId: 'rollover-test-claim'
  })
  host.stopDelivery()

  const unconditionalCloseCalls: string[] = []
  const guardedCloseCalls: string[] = []
  const releaseIdleCalls: string[] = []
  const syntheticAdmittedSends = new Map<string, number>()

  const getRecord = (id: string): AgentSessionRecord | null => {
    if (config.throwOnGetRecordFor?.(id)) {
      throw new Error(`record_${id}_unreadable`)
    }
    if (config.unreadableRecordFor?.(id)) {
      return null
    }
    return config.records.get(id)?.record ?? null
  }

  const origAdmittedSendCount = store.admittedSendCount
  store.admittedSendCount = (id: string) =>
    origAdmittedSendCount(id) + (syntheticAdmittedSends.get(id) ?? 0)
  store.getRecord = getRecord
  store.requireWritableRecord = (id: string): AgentSessionRecord => {
    const rec = config.records.get(id)?.record
    if (!rec) {
      throw new Error(`missing_record_${id}`)
    }
    return rec
  }
  store.getConversation = (id: string) => {
    const rec = getRecord(id)
    return rec ? agentSessionConversationView(rec) : null
  }
  store.listConversations = () => [...config.records.values()].map((entry) => entry.view)
  store.getVisibleSessionTabIndex = () => ({
    present: true,
    sessionIds: config.visibleSessionIds()
  })
  store.isSessionTabRetired = (id: string) => config.isRetiredTab?.(id) ?? false
  store.isSessionTabVisible = (id: string) =>
    config.isVisibleTab ? config.isVisibleTab(id) : !(config.isRetiredTab?.(id) ?? false)
  store.isSessionInBackground = (id: string) => config.backgroundSessionIds?.has(id) ?? false

  const busyFor = (id: string): boolean => config.isBusy?.(id) === true

  host.hasSession = () => false
  host.tabs.getSessionTabId = (id: string) => {
    if (config.backgroundSessionIds?.has(id) || config.isRetiredTab?.(id)) {
      return null
    }
    return config.records.has(id) ? `tab-${id}` : null
  }
  host.tabs.setSessionTabVisibility = async (id: string, visible: boolean) => {
    if (!visible) {
      config.onTabHidden?.(id)
    }
  }
  host.tabs.notifySessionTabHidden = () => undefined
  host.reads.agentStarting = () => false
  host.reads.startWindingDown = () => false
  const origPublishedWork = host.publishedWork
  host.publishedWork = (id: string) => {
    const base = origPublishedWork(id)
    return base
      ? { ...base, working: busyFor(id), actionablePrompts: [] }
      : ({
          liveFence: null,
          allowsObservation: true,
          working: busyFor(id),
          commandAdmission: { promptPending: false, owesSend: false, handoverOwesSend: false },
          owesAnySend: false,
          actionablePrompts: [],
          workViewKey: id
        } as unknown as ReturnType<typeof origPublishedWork>)
  }
  const origCurrentWork = host.currentWork
  host.currentWork = async (id: string) => {
    if (config.rejectCurrentWork?.(id)) {
      throw new Error('journal currentWork failed')
    }
    if (config.coldCurrentWork?.(id)) {
      return null
    }
    if (!config.records.has(id)) {
      return origCurrentWork(id)
    }
    const busy = busyFor(id)
    const workBusy = busy || config.currentWorkBusy?.(id) === true
    return {
      working: () => workBusy,
      hasActionablePrompt: () => false,
      prompts: () => [],
      owedWork: () => workBusy
    } as never
  }
  const nativeClose = host.close.bind(host)
  host.close = async (sessionId: string, cause, options = {}) => {
    const { admit, keepPersonInputAfter, evictedBy } = options
    if (config.useRealClose) {
      if (!admit) {
        unconditionalCloseCalls.push(sessionId)
        return nativeClose(sessionId, cause, options)
      }
      guardedCloseCalls.push(sessionId)
      const wrapped = (work: StructuredAgentSessionCloseWork) => {
        config.beforeAdmitClose?.(sessionId)
        const ok = admit(work)
        if (ok) {
          config.onCloseRecorded?.(sessionId, true)
        }
        return ok
      }
      return nativeClose(sessionId, cause, { admit: wrapped, keepPersonInputAfter, evictedBy })
    }
    if (admit) {
      guardedCloseCalls.push(sessionId)
      config.beforeAdmitClose?.(sessionId)
      const ok = admit({ sessionId, state: busyFor(sessionId) ? 'busy' : 'idle' })
      if (!ok) {
        throw new Error('The user kept this chat open.')
      }
      config.onCloseRecorded?.(sessionId, true)
    } else {
      unconditionalCloseCalls.push(sessionId)
      config.onCloseRecorded?.(sessionId, false)
    }
  }
  host.releaseIdleSession = async (id: string) => {
    releaseIdleCalls.push(id)
  }
  host.send = async (_caller, mutation) => {
    config.onSend?.(mutation.envelope.sessionId)
    return {
      ok: true,
      replayed: false,
      fence: 1,
      cursor: { epoch: 'ep-1', sequence: 1 },
      value: {
        clientMessageId: mutation.envelope.clientOperationId,
        queued: {
          messageId: mutation.envelope.clientOperationId,
          position: 0,
          state: 'dispatched'
        }
      }
    }
  }
  host.waitForSendSettlement = async () => undefined

  setStructuredAgentSessionHost(host)

  return {
    host,
    journalDatabase,
    store,
    warnings,
    unconditionalCloseCalls,
    guardedCloseCalls,
    releaseIdleCalls,
    admitSessionSend: (sessionId: string) => {
      syntheticAdmittedSends.set(sessionId, (syntheticAdmittedSends.get(sessionId) ?? 0) + 1)
    },
    dispose: async () => {
      setStructuredAgentSessionHost(null)
      await closeTestAgentSessionDatabase(config.stateDir)
    }
  }
}
