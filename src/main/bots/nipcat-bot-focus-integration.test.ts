import { describe, expect, it, vi } from 'vitest'
import { OWNER_ACTS_FOR } from '#shared/bots/access/bot-acts-for'
import type { AgentJournalMessageItem } from '#shared/agent-session/journal/agent-session-journal-types'
import type { BotItem } from '#shared/bots/items/bot-items'
import type { BotItemRecord } from './items/bot-items-schema'
import { botRulesBlock } from './turns/bot-preamble'
import { botLaunchedTurnRules, resolvedBotTurnRules } from './turns/bot-turn-rules-update'
import { createBotTurnNotes } from './turns/bot-turn-notes'
import { BotWorkRecord } from './work/bot-work-record'
import type { BotWorkRow } from './work/bot-work-store'
import { BOT_WORK_CHOICE_DEFAULTS } from '#shared/bots/settings/bot-work-choices'
import { botWorkChoiceTexts } from '#shared/bots/settings/bot-work-choice-texts'
import { createNipcatBotFocusPolicy, runWithNipcatBotFocus } from './nipcat-bot-focus-policy'
import { NIPCAT_NEEDS_YOU_HARD_BOUNDARY_RULE } from './nipcat-bot-focus-rules'
import { readNipcatActiveWork, resolveNipcatActiveWorkLane } from './nipcat-bot-active-work'
import { createNipcatWorkNoteGate } from './nipcat-bot-work-note'
import type { botStructuredSessionWiring } from './chats/bot-structured-session-wiring'
import type { BotWorkWorker } from './work/bot-work-types'
import { decorateBotSessionHostDeps, decorateBotWorkForFocus } from './nipcat-bot-focus-session'

const personMsg = (text: string): AgentJournalMessageItem => ({
  kind: 'message',
  role: 'user',
  blocks: [{ type: 'text', text }]
})

const unansweredQuestionNoteText = (cli = 'orca') =>
  botWorkChoiceTexts(BOT_WORK_CHOICE_DEFAULTS).questions.unanswered(cli)

describe('Nipcat Bot focus rules & hot-toggle parity', () => {
  it('toggles Needs you hard boundary ON -> OFF -> ON including fallback block without live bot', () => {
    const offBlock = botRulesBlock('antigravity', null, undefined, 'orca', false)
    const onBlock = botRulesBlock('antigravity', null, undefined, 'orca', true)
    expect(offBlock).not.toContain(NIPCAT_NEEDS_YOU_HARD_BOUNDARY_RULE)
    expect(onBlock).toContain(NIPCAT_NEEDS_YOU_HARD_BOUNDARY_RULE)

    const launched = botLaunchedTurnRules({
      block: onBlock,
      agent: 'antigravity',
      name: 'Mornye',
      cliCommand: 'orca',
      delivered: true,
      recorded: null,
      rebuilt: false
    })

    const policy = createNipcatBotFocusPolicy(true)
    policy.sync({ nipcatBotFocusEnabled: false })
    const flippedOff = runWithNipcatBotFocus(policy.snapshot(), () =>
      resolvedBotTurnRules(launched, 'bot-1', null)
    )
    expect(flippedOff.block).not.toContain(NIPCAT_NEEDS_YOU_HARD_BOUNDARY_RULE)

    policy.sync({ nipcatBotFocusEnabled: true })
    const flippedBackOn = runWithNipcatBotFocus(policy.snapshot(), () =>
      resolvedBotTurnRules(flippedOff, 'bot-1', null)
    )
    expect(flippedBackOn.block).toContain(NIPCAT_NEEDS_YOU_HARD_BOUNDARY_RULE)
  })

  it('keeps personTurns counting across ON and fires on 10th turn after toggling OFF', async () => {
    const policy = createNipcatBotFocusPolicy(true)
    const notes = createBotTurnNotes({
      focusPolicy: policy,
      audience: () => ({ kind: 'owner', actsFor: OWNER_ACTS_FOR }),
      agent: () => 'antigravity',
      recentChats: async () => null,
      activeWork: async () => ({
        key: 'empty',
        text: '',
        idle: [],
        idleLookItems: [],
        needsYou: []
      }),
      bot: () => ({ shares: [] }),
      choices: () => BOT_WORK_CHOICE_DEFAULTS,
      routeIdleItems: () => () => null
    })

    for (let i = 1; i <= 9; i += 1) {
      const note = await notes.turnNote('s-counter', 'bot-1', personMsg(`p${i}`))
      expect(note?.turns).toBe(String(i))
      expect(note?.text ?? '').not.toContain(unansweredQuestionNoteText())
      note?.given()
    }

    policy.sync({ nipcatBotFocusEnabled: false })
    const tenth = await notes.turnNote('s-counter', 'bot-1', personMsg('p10'))
    expect(tenth?.turns).toBe('10')
    expect(tenth?.text).toContain(unansweredQuestionNoteText())
  })
})

describe('Nipcat Bot focus Topic Lane activeWork & pre-hydration worker scope', () => {
  it('isolates Topic Lane items and workers when ON, restores global when OFF, and skips unrelated worker RPCs', async () => {
    const laneStore = {
      lanes: [
        { id: 'lane-home', botId: 'bot-1', slug: 'home', name: 'Home' },
        { id: 'lane-a', botId: 'bot-1', slug: 'lane-a', name: 'Lane A' },
        { id: 'lane-b', botId: 'bot-1', slug: 'lane-b', name: 'Lane B' }
      ],
      memberships: [
        { chatId: 'chat-home', laneId: 'lane-home' },
        { chatId: 'chat-a', laneId: 'lane-a' },
        { chatId: 'chat-b', laneId: 'lane-b' }
      ]
    }
    const makeItem = (num: number, laneId: string, chatId: string): BotItemRecord =>
      ({
        botId: 'bot-1',
        number: num,
        version: 1,
        title: `Item ${num}`,
        description: null,
        doneMeans: 'done',
        status: 'working',
        createdAt: 1000 + num,
        updatedAt: 1000 + num,
        lastActivityAt: 1000 + num,
        chatId,
        laneId,
        snoozedUntil: null,
        waitingNote: null,
        createdBy: null,
        owner: null
      }) as unknown as BotItemRecord

    const allItems = [
      makeItem(1, 'lane-a', 'chat-a'),
      ...Array.from({ length: 14 }, (_, idx) => makeItem(100 + idx, 'lane-b', 'chat-b'))
    ]
    const listQueries: { laneId?: string }[] = []
    const workerRpcDispatches: string[][] = []

    const workRows: BotWorkRow[] = [
      {
        rowId: 'r-a',
        botId: 'bot-1',
        dispatchId: 'disp-a',
        taskId: 't-a',
        host: { kind: 'local' },
        askedInApp: false,
        address: { source: 'chat', externalId: 'chat-a' }
      } as unknown as BotWorkRow,
      {
        rowId: 'r-b',
        botId: 'bot-1',
        dispatchId: 'disp-b',
        taskId: 't-b',
        host: { kind: 'local' },
        askedInApp: false,
        address: { source: 'chat', externalId: 'chat-b' }
      } as unknown as BotWorkRow
    ]

    const workRecord = new BotWorkRecord({
      store: () =>
        ({
          liveRows: async () => workRows,
          isOpenBatch: async (rows: readonly BotWorkRow[]) => rows.map(() => true),
          closeBatch: async () => 0
        }) as never,
      workers: async (dispatchIds) => {
        workerRpcDispatches.push([...dispatchIds])
        return new Map(
          dispatchIds.map((id) => [
            id,
            {
              dispatchId: id,
              title: `Worker ${id}`,
              agent: 'codex',
              state: 'working' as const,
              idle: false,
              hostName: null,
              startedAt: 1000
            } as unknown as BotWorkWorker
          ])
        )
      },
      workspaces: () => ({ read: async () => null }) as never,
      turnAddress: async () => null,
      conversationTitle: () => null
    })

    const runtime = {
      parts: {
        host: {
          requireStore: () => ({ getBotLanes: () => laneStore })
        },
        bots: {
          records: { list: () => [{ id: 'bot-1', itemsStale: undefined }] },
          botWork: workRecord,
          botItems: {
            store: () => ({
              list: async (query: { statuses?: string[]; laneId?: string; limit?: number }) => {
                listQueries.push({ laneId: query.laneId })
                const matching = allItems.filter(
                  (item) =>
                    (!query.statuses || query.statuses.includes(item.status)) &&
                    (!query.laneId || item.laneId === query.laneId)
                )
                return {
                  items: matching.slice(0, query.limit ?? 12),
                  counts: {
                    working: allItems.filter((i) => !query.laneId || i.laneId === query.laneId)
                      .length,
                    waiting: 0,
                    needs_you: 0,
                    planned: 0
                  }
                }
              }
            }),
            views: async (records: BotItemRecord[]) =>
              records.map(
                (record) =>
                  ({
                    ...record,
                    links: [],
                    asks: [],
                    comments: [],
                    activityCount: 0,
                    unread: false
                  }) as unknown as BotItem
              )
          }
        }
      }
    } as never

    const policy = createNipcatBotFocusPolicy(true)
    const scope = { items: { kind: 'everyone' as const }, workers: true }

    // ON + Topic Lane A: sees Item 1 + disp-a ONLY; disp-b never hits worker RPC!
    const topicSection = await readNipcatActiveWork(
      runtime,
      'bot-1',
      scope,
      { agent: 'antigravity', cliCommand: 'orca' },
      'chat-a',
      policy.snapshot()
    )
    expect(topicSection.text).toContain('Item 1')
    expect(topicSection.text).not.toContain('Item 100')
    expect(workerRpcDispatches.flat()).toEqual(['disp-a'])
    expect(listQueries.some((q) => q.laneId === 'lane-a')).toBe(true)

    // OFF + Topic Lane A: restores global read including Lane B.
    workerRpcDispatches.length = 0
    policy.sync({ nipcatBotFocusEnabled: false })
    const offSection = await readNipcatActiveWork(
      runtime,
      'bot-1',
      scope,
      { agent: 'antigravity', cliCommand: 'orca' },
      'chat-a',
      policy.snapshot()
    )
    expect(offSection.text).toContain('Item 100')
    expect(workerRpcDispatches.flat()).toEqual(['disp-a', 'disp-b'])

    // Verify lane resolver catches cross-bot mismatch.
    expect(resolveNipcatActiveWorkLane(runtime, 'bot-other', 'chat-a')).toEqual({
      kind: 'unavailable'
    })
  })
})

describe('Nipcat Bot focus session host decorator & delivery-gated work note', () => {
  it('commits work note only on plan.given, resets on uncertain/unrun/compacted, and bypasses when OFF', async () => {
    const policy = createNipcatBotFocusPolicy(true)
    const workGate = createNipcatWorkNoteGate(policy)
    const rawDetail = {
      kind: 'note' as const,
      text: '[Orca: worker disp-1 working]',
      fingerprint: 'fp-1'
    }
    const baseWork = {
      handedOver: vi.fn(),
      turnEnded: vi.fn(),
      turnNote: vi.fn(async () => rawDetail.text),
      readTurnNoteDetail: vi.fn(async () => rawDetail)
    }
    const decoratedWork = decorateBotWorkForFocus(baseWork, workGate, policy)

    const fakeWired = {
      resolveSessionInstructions: vi.fn(async () => 'preamble'),
      onContextCleared: vi.fn(),
      onProviderSwitched: vi.fn(),
      turnContext: {
        plan: vi.fn(async (sessionId: string, msg: AgentJournalMessageItem) => {
          const note = await decoratedWork.turnNote(sessionId, msg)
          return note ? { text: note, given: vi.fn(), uncertain: vi.fn(() => undefined) } : null
        }),
        launchUpdate: vi.fn(async () => null),
        compacted: vi.fn(),
        unrun: vi.fn(),
        providerDisconnected: vi.fn(),
        dispose: vi.fn()
      }
    } as unknown as ReturnType<typeof botStructuredSessionWiring>

    const hostDeps = decorateBotSessionHostDeps(fakeWired, { policy, workGate })
    const msg = personMsg('check status')

    // Turn 1 prepared but NOT given -> Turn 2 still emits.
    const p1 = await hostDeps.turnContext.plan('s1', msg, undefined, 'm1')
    expect(p1?.text).toBe(rawDetail.text)
    const p2 = await hostDeps.turnContext.plan('s1', msg, undefined, 'm2')
    expect(p2?.text).toBe(rawDetail.text)

    // Deliver Turn 2 -> Turn 3 is suppressed.
    p2?.given({ instructionsRecorded: true } as never)
    const p3 = await hostDeps.turnContext.plan('s1', msg, undefined, 'm3')
    expect(p3).toBeNull()

    // Uncertain -> Turn 4 resends.
    p2?.uncertain?.()
    const p4 = await hostDeps.turnContext.plan('s1', msg, undefined, 'm4')
    expect(p4?.text).toBe(rawDetail.text)
    p4?.given({ instructionsRecorded: true } as never)

    // Compacted -> Turn 5 resends.
    hostDeps.turnContext.compacted?.('s1')
    const p5 = await hostDeps.turnContext.plan('s1', msg, undefined, 'm5')
    expect(p5?.text).toBe(rawDetail.text)
    p5?.given({ instructionsRecorded: true } as never)

    // Toggle OFF -> Turn 6 and Turn 7 both emit via native turnNote without dedupe.
    policy.sync({ nipcatBotFocusEnabled: false })
    const p6 = await hostDeps.turnContext.plan('s1', msg, undefined, 'm6')
    const p7 = await hostDeps.turnContext.plan('s1', msg, undefined, 'm7')
    expect(p6?.text).toBe(rawDetail.text)
    expect(p7?.text).toBe(rawDetail.text)
    expect(baseWork.turnNote).toHaveBeenCalledTimes(2)

    hostDeps.turnContext.dispose?.()
  })
})
