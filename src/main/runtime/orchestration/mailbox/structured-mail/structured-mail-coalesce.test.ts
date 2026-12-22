import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENT_SESSION_ATTACHMENTS_DIR_NAME } from '#shared/agent-session/agent-session-attachments'
import { agentSessionConversationView } from '#shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import { testOrcaSessionId } from '#shared/agent-session/identity/orca-session-address-test-fixture'
import { orchestrationMailNotice } from '#shared/agent-session/journal/agent-session-message-source'
import type { AgentJournalMessageItem } from '#shared/agent-session/journal/agent-session-journal-types'
import { makeTestBot } from '#shared/bots/core/bot.test-fixture'
import { BOT_WORK_CHOICE_DEFAULTS } from '#shared/bots/settings/bot-work-choices'
import { BOT_ITEM_MAIL_SENDER } from '#shared/bots/items/bot-item-mail-sender'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'
import { BotItemsStore } from '../../../../bots/items/bot-items-store'
import { setAgentSessionAttachmentStore } from '../../../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import { setStructuredAgentSessionHost } from '../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { agentSessionRecordFixture } from '../../../../native-chat/testing/agent-session-record-test-fixture'
import { sendBotItemMail } from '../../../rpc/methods/bots/items/items-mail'
import { OrchestrationDb } from '../../db/orchestration-db'
import '../../db/contract-constants'
import '../../db/messages/mailbox-routing-page'
import '../../db/dispatch-row-writer'
import type { MessageType } from '../../db/orchestration-records'
import { observeTerminalWorkerExit } from '../../workers/lifecycle/worker-exit-observation'
import { OrchestrationStructuredMailboxPointerDelivery } from '../structured-pointer/structured-mailbox-pointer-delivery'
import type { StructuredMailboxPointerHost } from '../structured-pointer/structured-mailbox-pointer-host-contract'
import {
  STRUCTURED_MAIL_COALESCE_MAX_WAIT_MS,
  STRUCTURED_MAIL_COALESCE_MS
} from './structured-mail-coalesce'

const SESSION = testOrcaSessionId('00000000-0000-4000-8000-000000000133')
const MAILBOX = `orca_session_id:${SESSION}`
const UPLOAD_ID = '11111111-1111-4111-8111-111111111111'

class MiniChat {
  cards: AgentJournalMessageItem[] = []
  idle = true
  host(): StructuredMailboxPointerHost {
    return {
      send: async (input) => {
        if (!input.stillOwed()) {
          return { kind: 'obsolete' }
        }
        this.cards.push(input.body)
        input.admitted?.()
        return { kind: 'sent', state: 'accepted' }
      },
      observe: async () => ({ kind: 'accepted' }),
      observeMail: async () => ({
        epoch: 'e1',
        state: { kind: 'accepted' },
        body: null,
        withdrawal: 'unknown'
      }),
      wakeQueue: () => undefined,
      withdraw: async () => ({ kind: 'accepted' }),
      idle: async () => this.idle,
      currentFence: () => 1,
      watchJournal: () => () => undefined
    }
  }
  handed(): string[][] {
    return this.cards.map(
      (body) => orchestrationMailNotice(body.from)?.messages.map((m) => m.messageId) ?? []
    )
  }
}

async function drain(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  for (let i = 0; i < 8; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(0)
  }
}

describe('structured mail 2.5s coalescing, solo image fidelity, and terminal noise suppression', () => {
  let db: OrchestrationDb
  let chat: MiniChat
  let dirs: string[] = []

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    db = new OrchestrationDb(':memory:')
    chat = new MiniChat()
    dirs = []
  })

  afterEach(() => {
    setStructuredAgentSessionHost(null)
    setAgentSessionAttachmentStore(null)
    db.close()
    vi.useRealTimers()
    for (const dir of dirs) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function makeLane() {
    return new OrchestrationStructuredMailboxPointerDelivery({
      getDb: () => db,
      getMessageWaiters: () => undefined,
      resolveStructuredTarget: (h) =>
        h === MAILBOX ? { sessionId: SESSION, dispatchId: null } : null,
      mailboxEnded: () => false,
      unresolvedCustody: () => 'elsewhere',
      getCliCommand: () => 'orca',
      senderSnapshot: () => ({ name: 'worker', agent: null }),
      host: chat.host()
    })
  }

  const insertItemMail = (subject: string, extraPayload: Record<string, unknown> = {}) =>
    db.messages.insertMessage({
      from: BOT_ITEM_MAIL_SENDER,
      to: MAILBOX,
      subject,
      body: subject,
      type: 'status',
      payload: JSON.stringify({
        botItems: [{ uid: 'u1', number: 1, eventId: 'e1', kind: 'commented' }],
        ...extraPayload
      }),
      orcaAuthored: 'item-mail'
    }).id

  const insertPeer = (subject: string, type: MessageType, payload?: Record<string, unknown>) =>
    db.messages.insertMessage({
      from: 'orca_session_id:worker-1',
      to: MAILBOX,
      subject,
      body: subject,
      type,
      ...(payload ? { payload: JSON.stringify(payload) } : {})
    }).id

  it('coalesces image-less orca:items and parallel worker_done within 2,500ms into a single folded card', async () => {
    const delivery = makeLane()
    const m1 = insertItemMail('item comment 1')
    delivery.deliverForHandle(MAILBOX)
    await drain(500)
    const m2 = insertItemMail('item status 2')
    delivery.deliverForHandle(MAILBOX)
    await drain(500)
    const w1 = insertPeer('worker A done', 'worker_done', { outcome: 'succeeded' })
    const w2 = insertPeer('worker B done', 'worker_done', { outcome: 'succeeded' })
    delivery.deliverForHandle(MAILBOX)
    await drain(500)

    // Still inside the debounced window: 0 LLM wakes so far.
    expect(chat.handed()).toEqual([])

    await drain(STRUCTURED_MAIL_COALESCE_MS)
    expect(chat.handed()).toEqual([[m1, m2, w1, w2]])
    expect(chat.cards).toHaveLength(1)
  })

  it.each([
    ['question', () => insertPeer('need input?', 'question')],
    ['escalation', () => insertPeer('blocked on CI', 'escalation')],
    ['handoff', () => insertPeer('take item 7', 'handoff')],
    ['owner Needs-you reply', () => insertItemMail('owner answered', { needsYouReply: true })]
  ])(
    'interrupts an active 2,500ms wait at 0ms for %s and drains queued mail together',
    async (_label, sendUrgent) => {
      const delivery = makeLane()
      const queuedItem = insertItemMail('background item update')
      const queuedDone = insertPeer('helper done', 'worker_done', { outcome: 'succeeded' })
      delivery.deliverForHandle(MAILBOX)
      await drain(800)
      expect(chat.handed()).toEqual([])

      const urgent = sendUrgent()
      delivery.deliverForHandle(MAILBOX)
      await drain(0)

      expect(chat.handed()).toEqual([[queuedItem, queuedDone, urgent]])
    }
  )

  it('enforces the 5,000ms maxWait anti-starvation ceiling under continuous arrivals', async () => {
    const delivery = makeLane()
    const ids: string[] = []
    for (const step of [0, 1_500, 1_500, 1_500]) {
      if (step > 0) {
        await drain(step)
      }
      ids.push(insertItemMail(`arrival-${ids.length + 1}`))
      delivery.deliverForHandle(MAILBOX)
      await drain(0)
    }
    // 4,500ms elapsed since first message: still holding before 5,000ms cap.
    expect(chat.handed()).toEqual([])
    await drain(STRUCTURED_MAIL_COALESCE_MAX_WAIT_MS - 4_500)
    expect(chat.handed()).toEqual([ids])
  })

  it('delivers immediately without re-arming a fresh 5,000ms window when a 5,001ms redrive beats the timer callback', async () => {
    const delivery = makeLane()
    const startMs = Date.now()
    const m1 = insertItemMail('burst-1')
    delivery.deliverForHandle(MAILBOX)
    await drain(0)
    expect(chat.handed()).toEqual([])

    // Jump wall clock straight to 5,001ms BEFORE the 2,500ms setTimeout callback runs, then arrive m2.
    vi.setSystemTime(startMs + STRUCTURED_MAIL_COALESCE_MAX_WAIT_MS + 1)
    const m2 = insertItemMail('burst-2-at-5001ms')
    delivery.deliverForHandle(MAILBOX)
    for (let i = 0; i < 6; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }

    // Must flush in the same 5,001ms turn instead of starting another 5s coalescing window!
    expect(chat.handed()).toEqual([[m1, m2]])
  })

  it('folds image-less orca:items together while keeping image-bearing orca:items on its own card with image blocks', async () => {
    const storeRoot = mkdtempSync(join(tmpdir(), 'orca-mail-img-'))
    dirs.push(storeRoot)
    const storeDir = join(storeRoot, AGENT_SESSION_ATTACHMENTS_DIR_NAME)
    const imgPath = join(storeDir, UPLOAD_ID, 'shot.png')
    mkdirAndWritePng(imgPath)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: tests attachment path resolution against minimal rootDir seam.
    setAgentSessionAttachmentStore({
      rootDir: storeDir
    } as Parameters<typeof setAgentSessionAttachmentStore>[0])

    const delivery = makeLane()
    const plain1 = insertItemMail('plain 1')
    const plain2 = insertItemMail('plain 2')
    const withImg = insertItemMail('with screenshot', { images: [imgPath] })
    // Urgent tail wakes at 0ms so batch admission runs immediately.
    const ask = insertPeer('review screenshot?', 'question')
    delivery.deliverForHandle(MAILBOX)
    await drain(0)

    expect(chat.handed()).toEqual([[plain1, plain2], [withImg], [ask]])
    expect(chat.cards[1]?.blocks).toEqual(
      expect.arrayContaining([{ type: 'image-ref', path: imgPath }])
    )
  })

  it('skips pure terminal-close wakes without live workers, wakes when an orphan worker is still active, and mutes post-worker_done teardown escalations', async () => {
    const items = BotItemsStore.open(':memory:')
    const wakes: string[] = []
    const bot = makeTestBot({
      id: 'bot-1',
      folderWorkspaceId: 'bot-home-1',
      chatSessionId: SESSION
    })
    const homeRecord = agentSessionRecordFixture({
      sessionId: SESSION,
      location: { workspaceId: folderWorkspaceKey(bot.folderWorkspaceId) }
    })
    const homeView = agentSessionConversationView(homeRecord)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: read-only conversation store seam for terminal-close wake policy test.
    setStructuredAgentSessionHost({
      deps: {
        store: {
          getRecord: (id: string) => (id === SESSION ? homeRecord : null),
          getConversation: (id: string) => (id === SESSION ? homeView : null),
          listConversations: () => [homeView],
          getVisibleSessionTabIndex: () => ({ present: true, sessionIds: [SESSION] })
        }
      }
    } as unknown as Parameters<typeof setStructuredAgentSessionHost>[0])
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: targeted runtime seam for sendBotItemMail wake suppression test.
    const runtime = {
      bots: { list: () => [bot], workChoices: () => BOT_WORK_CHOICE_DEFAULTS },
      lookAround: { botOfLook: () => null, botOfTidyUp: () => null },
      getExistingOrchestrationDb: () => db,
      getOrchestrationDb: () => db,
      ensureStructuredAgentSessionHost: async () => {},
      notifyMessageArrived: (to: string) => wakes.push(to),
      requireStore: () => ({
        getBotLanes: () => ({
          lanes: [
            {
              id: 'home',
              botId: 'bot-1',
              homeOf: 'owner',
              slug: 'home',
              name: 'Home',
              purpose: '',
              charter: '',
              charterRevision: 1,
              defaults: {},
              currentChatId: SESSION,
              state: 'active',
              sortOrder: 0,
              version: 1,
              createdAt: 1,
              updatedAt: 1
            }
          ],
          memberships: [
            { laneId: 'home', chatId: SESSION, generation: 1, status: 'current', startedAt: 1 }
          ]
        })
      }),
      botItems: {
        openedStore: () => items,
        itemWrites: { itemsRevision: () => 1, itemsUnchanged: () => true },
        currentVersion: async (uid: string) => items.get(uid)?.version ?? null,
        changed: () => {},
        chatRootOf: (id: string) => id,
        chatSource: () => ({ kind: 'home' as const, title: 'Home Chat' }),
        owningChat: ({ chatId }: { chatId: string }) => ({
          id: chatId,
          kind: 'home' as const,
          title: 'Home Chat'
        })
      }
    } as unknown as Parameters<typeof sendBotItemMail>[0]

    try {
      const actor = { kind: 'bot' as const, botId: 'bot-1', chatId: SESSION }
      const idleItem = items.add(
        {
          ownerBotId: 'bot-1',
          chatId: SESSION,
          laneId: 'home',
          source: { kind: 'home', title: 'Home Chat' },
          title: 'Idle item',
          status: 'working',
          links: []
        },
        actor
      )
      items.ownerStatus({ uids: [idleItem.uid], to: 'canceled' }, { kind: 'owner' })
      expect(items.owedMail(0).mails).toEqual([])
      expect(wakes).toEqual([])

      // Now attach a live running worker to a second item and have the owner cancel it -> MUST wake!
      const run = db.runs.createRun({
        objective: 'work',
        coordinatorHandle: MAILBOX,
        coordinatorPaneKey: null,
        coordinatorOrcaSessionId: SESSION
      })
      const task = db.tasks.createTask({ runId: run.id, spec: 'implement feature' })
      const { dispatch } = db.workerStarts.createStartingWorkerDispatch({
        creator: { kind: 'system' },
        maxDepth: 5,
        taskId: task.id,
        startOptions: {}
      })
      db.workerAuthority.prepareStartingWorkerAuthority({
        dispatchId: dispatch.id,
        handle: 'term_worker_1',
        paneKey: 'tab_w:22222222-2222-4222-8222-222222222222',
        processIncarnation: 'inc-1',
        hostScope: JSON.stringify({ kind: 'local', hostId: 'local' }),
        worktreeId: 'repo-1::/wt',
        terminalOwnership: 'created',
        effects: [],
        setupState: 'not_applicable'
      })
      db.workerDispatches.markWorkerDispatchReady(dispatch.id)

      const liveItem = items.add(
        {
          ownerBotId: 'bot-1',
          chatId: SESSION,
          laneId: 'home',
          source: { kind: 'home', title: 'Home Chat' },
          title: 'Active worker item',
          status: 'working',
          links: [{ kind: 'dispatch', ref: dispatch.id }]
        },
        actor
      )
      items.ownerStatus({ uids: [liveItem.uid], to: 'canceled' }, { kind: 'owner' })
      const [liveCloseMail] = items.owedMail(0).mails
      expect(await sendBotItemMail(runtime, liveCloseMail!)).toBe(true)
      expect(wakes).toEqual([MAILBOX])

      // Settle the worker via worker_done, then simulate non-zero process teardown -> 0 escalations!
      db.workerReports.settleWorkerReport({
        taskId: task.id,
        dispatchId: dispatch.id,
        outcome: 'succeeded',
        result: JSON.stringify({ provenance: 'worker_report', outcome: 'succeeded' })
      })
      const exitNotify = vi.fn()
      observeTerminalWorkerExit(
        db,
        'rt-1',
        {
          handle: 'term_worker_1',
          paneKey: 'tab_w:22222222-2222-4222-8222-222222222222',
          processIncarnation: 'inc-1',
          error: 'process exited with code 143',
          options: { workerProcessExited: true, terminationReason: 'exited' },
          processExited: true,
          processDeathCertified: true,
          gone: { reason: 'exited', cause: 'exit code 143', lastOutput: undefined }
        },
        { getDb: () => db, isWaitingForMail: () => false, notify: exitNotify }
      )
      expect(db.runDeliveries.getUnreadRunMailbox(run.id, 10, ['escalation'])).toEqual([])
      expect(exitNotify).not.toHaveBeenCalled()
    } finally {
      items.dispose()
    }
  })
})

function mkdirAndWritePng(filePath: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
}
