import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatusIpcPayload } from '../../shared/agent-status/contracts/agent-status-ipc-payload'
import type { ConnectorTurnProgressMode } from '../../shared/connectors/connector-turn-progress-contract'
import {
  ConversationTurnProgress,
  type TurnProgressEvent
} from './external-conversation-turn-progress'

const PANE = 'pane-1'
const SESSION = 'chat-1'
const TURN_AT = 10_000
const link = {
  link: {
    source: 'testchan',
    externalId: 'thread-1',
    paneKey: PANE,
    sessionId: SESSION
  },
  workspace: { worktreeId: 'wt-1' }
}

function row(
  extra: Partial<Pick<AgentStatusIpcPayload, 'state' | 'mainAgent' | 'toolName' | 'toolInput'>> = {}
): Pick<AgentStatusIpcPayload, 'state' | 'mainAgent' | 'toolName' | 'toolInput'> {
  return { state: 'working', toolName: 'read_file', toolInput: 'README.md', ...extra }
}

function harness(options: {
  mode?: ConnectorTurnProgressMode
  row?: ReturnType<typeof row>
  reasoning?: () => string
  assistant?: () => string
}) {
  const events: TurnProgressEvent[] = []
  let mode = options.mode ?? 'off'
  let turnId: number | null = TURN_AT
  let currentRow = options.row ?? row()
  let observerCb: (() => void) | null = null
  const release = vi.fn()
  const subscribe = vi.fn((_sessionId: string, cb: () => void) => {
    observerCb = cb
    return release
  })
  const readTail = vi.fn(async (_sessionId: string, role: 'reasoning' | 'assistant') => {
    return role === 'reasoning' ? (options.reasoning?.() ?? '') : (options.assistant?.() ?? '')
  })
  const progress = new ConversationTurnProgress({
    emit: (event) => events.push(event),
    readHookRow: () => currentRow,
    toldTurn: () => turnId,
    linkedFor: () => link,
    progressFor: () => mode,
    observeJournalPublications: subscribe,
    latestRunningMessageText: readTail
  })
  return {
    progress,
    events,
    subscribe,
    release,
    readTail,
    publish: () => observerCb?.(),
    setMode: (next: ConnectorTurnProgressMode) => {
      mode = next
    },
    setTurn: (next: number | null) => {
      turnId = next
    },
    setRow: (next: ReturnType<typeof row>) => {
      currentRow = next
    }
  }
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(TURN_AT + 500)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('ConversationTurnProgress', () => {
  it('emits nothing and subscribes to nothing when progress is off', async () => {
    const h = harness({ mode: 'off' })
    h.progress.observe(PANE)
    await flush()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.events).toEqual([])
    expect(h.subscribe).not.toHaveBeenCalled()
    expect(h.readTail).not.toHaveBeenCalled()
  })

  it('status mode emits phase, summary and toolName from the row only, throttled at 1200ms', async () => {
    const h = harness({ mode: 'status' })
    h.progress.observe(PANE)
    expect(h.events).toHaveLength(1)
    expect(h.events[0]).toMatchObject({
      kind: 'turn-progress',
      turnId: TURN_AT,
      phase: 'tool',
      summary: 'Reading README.md',
      toolName: 'read_file',
      elapsedMs: 500,
      conversation: { source: 'testchan', externalId: 'thread-1' }
    })
    expect(h.events[0]).not.toHaveProperty('reasoningTail')
    expect(h.subscribe).not.toHaveBeenCalled()
    expect(h.readTail).not.toHaveBeenCalled()

    h.setRow(row({ toolName: 'shell', toolInput: 'pnpm test' }))
    h.progress.observe(PANE)
    expect(h.events).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_199)
    await flush()
    expect(h.events).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(h.events).toHaveLength(2)
    expect(h.events[1]).toMatchObject({
      phase: 'tool',
      summary: 'Running pnpm test',
      toolName: 'shell'
    })
    expect(h.readTail).not.toHaveBeenCalled()
  })

  it('thinking mode watches the journal, throttles reads and seals the tail', async () => {
    let thought = 'first thought'
    const h = harness({
      mode: 'thinking',
      row: row({ toolName: undefined, toolInput: undefined }),
      reasoning: () => thought
    })
    h.progress.observe(PANE)
    await flush()
    expect(h.subscribe).toHaveBeenCalledWith(SESSION, expect.any(Function))
    expect(h.events).toHaveLength(1)
    expect(h.events[0]).toMatchObject({ phase: 'thinking', reasoningTail: 'first thought' })

    thought = 'second thought'
    h.publish()
    await flush()
    expect(h.readTail).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_200)
    await flush()
    expect(h.readTail).toHaveBeenCalledTimes(2)
    expect(h.events.at(-1)).toMatchObject({
      phase: 'thinking',
      reasoningTail: 'second thought'
    })

    h.progress.forget(PANE)
    expect(h.release).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.readTail).toHaveBeenCalledTimes(2)
  })

  it('never leaks a reasoning tail to status mode and drops a secret thought in thinking mode', async () => {
    const status = harness({ mode: 'status', reasoning: () => 'private thought' })
    status.progress.observe(PANE)
    await flush()
    expect(JSON.stringify(status.events)).not.toContain('private thought')
    expect(status.readTail).not.toHaveBeenCalled()

    const thinking = harness({
      mode: 'thinking',
      row: row({ toolName: undefined, toolInput: undefined }),
      reasoning: () => 'api_key = sk-abcdefgh12345678'
    })
    thinking.progress.observe(PANE)
    await flush()
    expect(thinking.events).toHaveLength(1)
    expect(thinking.events[0]).not.toHaveProperty('reasoningTail')
  })

  it('releases the journal observer when the turn ends, the source mode turns off, or it disposes', async () => {
    const ended = harness({ mode: 'thinking', reasoning: () => 'thought' })
    ended.progress.observe(PANE)
    await flush()
    expect(ended.subscribe).toHaveBeenCalledTimes(1)
    ended.setTurn(null)
    ended.progress.observe(PANE)
    expect(ended.release).toHaveBeenCalledTimes(1)

    const switched = harness({ mode: 'thinking', reasoning: () => 'thought' })
    switched.progress.observe(PANE)
    await flush()
    switched.setMode('status')
    switched.progress.observe(PANE)
    expect(switched.release).toHaveBeenCalledTimes(1)

    const forgotten = harness({ mode: 'thinking', reasoning: () => 'thought' })
    forgotten.progress.observe(PANE)
    await flush()
    forgotten.progress.forgetSource('testchan')
    expect(forgotten.release).toHaveBeenCalledTimes(1)

    const disposed = harness({ mode: 'thinking', reasoning: () => 'thought' })
    disposed.progress.observe(PANE)
    await flush()
    disposed.progress.clear()
    expect(disposed.release).toHaveBeenCalledTimes(1)
  })
})
