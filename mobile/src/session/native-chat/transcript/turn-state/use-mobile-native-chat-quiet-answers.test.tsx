import { createElement } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import type { NativeChatMessage } from '../../../../../../src/shared/native-chat/native-chat-types'
import { phoneBotSchema } from '../../../../bots/core/host-bots-operations'
import type { RouteBot } from '../../../../bots/panel/use-route-bot'
import { MobileNativeChatBotIdentityContext } from '../../mobile-native-chat-bot-identity'
import { MobileSessionBotIdentity } from '../../MobileSessionBotIdentity'
import { useMobileNativeChatQuietAnswers } from './use-mobile-native-chat-quiet-answers'
import { useMobileNativeChatTranscriptRows } from './use-mobile-native-chat-transcript-rows'

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) }
}))
vi.mock('../../slack-mirror/MobileSlackMirrorSheet', () => ({ MobileSlackMirrorSheet: () => null }))

let clock = 0
const say = (id: string, role: NativeChatMessage['role'], text: string): NativeChatMessage => ({
  id,
  role,
  source: 'transcript',
  timestamp: (clock += 1),
  blocks: [{ type: 'text', text }]
})
const run = (id: string, command: string): NativeChatMessage => ({
  id,
  role: 'assistant',
  source: 'transcript',
  timestamp: (clock += 1),
  blocks: [{ type: 'tool-call', name: 'Bash', input: { command }, callId: id, state: 'completed' }]
})

// A bot's working turn that waits quietly between its commands.
const rows = [
  say('ask', 'user', 'Build and test the release.'),
  run('build', 'pnpm build &'),
  say('wait', 'assistant', '\n\n**NO_REPLY**'),
  run('test', 'pnpm test &')
]
const turnKeys = rows.map(() => 'ask')
const turnDiffs: ReadonlyMap<string, unknown> = new Map()
const working = () => true

let renderer: ReactTestRenderer | null = null
let result: {
  undrawnRows: ReadonlySet<number>
  trailingRunIndex: number
  runs: string[][]
} | null = null

afterEach(() => {
  act(() => renderer?.unmount())
  renderer = null
  result = null
})

function Harness() {
  const { undrawnRows, markerAnswers, directUserTurns } = useMobileNativeChatQuietAnswers({
    enabled: true,
    rows,
    turnKeys,
    turnDiffs,
    inLiveWorkingTurn: working,
    stepTurn: working
  })
  const { trailingRunIndex, workRuns } = useMobileNativeChatTranscriptRows({
    enabled: true,
    rows,
    turnKeys,
    receipts: null,
    undrawnRows,
    markerAnswers,
    directUserTurns,
    completedByTurn: {},
    expandedTurnKeys: new Set(),
    liveReasoningId: undefined,
    turnDiffs,
    replyActionIndices: new Set()
  })
  result = {
    undrawnRows,
    trailingRunIndex,
    runs: [...workRuns.heads.values()].map((run) => run.map((message) => message.id))
  }
  return null
}

function mount(inBotChat: boolean) {
  const harness = createElement(Harness)
  act(() => {
    renderer = create(
      inBotChat
        ? createElement(
            MobileNativeChatBotIdentityContext.Provider,
            { value: { name: 'Scout', avatar: { kind: 'mascot', id: 'A1' } } },
            harness
          )
        : harness
    )
  })
}

it("leaves out a bot's marker-only answer, so its turn's calls stay one live run", () => {
  mount(true)
  expect([...result!.undrawnRows]).toEqual([2])
  expect(result!.runs).toEqual([['build', 'test']])
  expect(result!.trailingRunIndex).toBe(3)
})

it("leaves out a bot's marker-only answer in another chat of its workspace", () => {
  const bot = phoneBotSchema.parse({
    id: 'bot-1',
    name: 'Scout',
    folder: 'scout',
    folderWorkspaceId: 'folder-1',
    agent: 'claude',
    paused: false,
    avatar: null,
    chatSessionId: 'home-chat',
    notifications: { needsPermission: false, taskComplete: false, couldNotFinish: false },
    members: [],
    slack: null,
    linear: null,
    github: null,
    google: false
  })
  const routeBot: RouteBot = {
    bot,
    avatar: { kind: 'mascot', id: 'A1' },
    activity: null,
    listStatus: null,
    needsYou: 0,
    applyBot: () => {},
    refresh: () => {},
    reads: 0,
    itemReads: 0,
    hostKey: 'host-1'
  }
  // A topic chat: neither the bot's Home Chat nor a linked thread, so it carries no identity.
  const controller = {
    connection: { client: null, connState: 'connected' },
    bot: { routeBot },
    selection: { activeSessionTab: { type: 'agent-session', sessionId: 'topic-chat' } }
  } as unknown as Parameters<typeof MobileSessionBotIdentity>[0]['controller']
  act(() => {
    renderer = create(
      <MobileSessionBotIdentity controller={controller}>
        <Harness />
      </MobileSessionBotIdentity>
    )
  })
  expect([...result!.undrawnRows]).toEqual([2])
})

it('draws a Markdown-dressed marker as written outside a bot chat', () => {
  mount(false)
  expect(result!.undrawnRows.size).toBe(0)
  // The marker splits the calls, and a lone call is no run.
  expect(result!.runs).toEqual([])
})

it('preserves direct-user dirty-tail quotes in mobile turn folding when directUserTurns is passed', () => {
  const directRows: NativeChatMessage[] = [
    say('u-quote', 'user', '为什么会出现 NO_REPLY力量？'),
    say('a-explain', 'assistant', 'Earlier step.'),
    run('teardown', 'orca task status'),
    say('a-quote', 'assistant', 'NO_REPLY力量')
  ]
  const directTurnKeys = directRows.map(() => 'u-quote')
  let foldedRows: ReadonlySet<number> = new Set()
  let undrawn: ReadonlySet<number> = new Set()
  function DirectHarness() {
    const answers = useMobileNativeChatQuietAnswers({
      enabled: true,
      rows: directRows,
      turnKeys: directTurnKeys,
      turnDiffs,
      inLiveWorkingTurn: () => false,
      stepTurn: undefined
    })
    const { fold } = useMobileNativeChatTranscriptRows({
      enabled: true,
      rows: directRows,
      turnKeys: directTurnKeys,
      receipts: null,
      undrawnRows: answers.undrawnRows,
      markerAnswers: answers.markerAnswers,
      directUserTurns: answers.directUserTurns,
      completedByTurn: { 'u-quote': { startedAt: 0, workedSeconds: 2, thinking: false } },
      expandedTurnKeys: new Set(),
      liveReasoningId: undefined,
      turnDiffs,
      turnBars: {
        bars: new Map(),
        quiet: { ids: new Set(), turns: new Set() },
        active: null,
        activeTurnKey: undefined
      },
      replyActionIndices: new Set()
    })
    foldedRows = fold.foldedRows
    undrawn = answers.undrawnRows
    return null
  }
  act(() => {
    renderer = create(
      createElement(
        MobileNativeChatBotIdentityContext.Provider,
        { value: { name: 'Scout', avatar: { kind: 'mascot', id: 'A1' } } },
        createElement(DirectHarness)
      )
    )
  })
  expect(undrawn.has(3)).toBe(false)
  expect(foldedRows.has(3)).toBe(false)
})
