import { describe, expect, it, vi } from 'vitest'
import { BOT_WORK_NOTE_TIMEOUT_MS, BotWorkRecord } from './bot-work-record'
import { botWorkTurnNote } from './bot-work-turn-note'
import type { BotWorkRow } from './bot-work-store'
import type { BotWorkWorker } from './bot-work-types'

const row: BotWorkRow = {
  rowId: 'row-1',
  generation: 1,
  botId: 'bot-1',
  address: { source: 'chat', externalId: 'chat-1' },
  taskId: 'task-1',
  dispatchId: 'dispatch-1',
  host: 'env-1',
  current: true,
  askedInApp: false,
  createdAt: 1,
  closedAt: null,
  closeReason: null
}

function finishedRemoteWorker(worktreeId: string): BotWorkWorker {
  return {
    dispatchId: 'dispatch-1',
    taskId: 'task-1',
    title: 'Fix it',
    agent: 'claude',
    state: 'completed',
    stopped: false,
    startFailed: false,
    host: 'env-1',
    hostName: 'build-box',
    worktreeId,
    startedAt: 1,
    settledAt: 2
  }
}

describe('botWorkTurnNote', () => {
  it("quotes a finished remote worker's worktree id so a spaced or $ path survives a paste", () => {
    const note = botWorkTurnNote({
      row,
      worker: finishedRemoteWorker("repo-1::/home/me/My Work/$HOME's"),
      workspace: null
    })

    expect(note).toContain(`--worktree 'id:repo-1::/home/me/My Work/$HOME'\\''s' --spec '...'`)
    expect(note).toContain(
      'Unless `SOUL.md` has you do code work yourself, start a new worker in its workspace for code follow-ups'
    )
  })

  it('scopes follow-ups to code work and keeps local file edits with workers', () => {
    const runningNote = botWorkTurnNote({
      row,
      worker: {
        ...finishedRemoteWorker('repo-1::/home/me/client-pack'),
        host: 'local',
        hostName: null,
        state: 'working',
        settledAt: null
      },
      workspace: { name: 'client-pack', branch: null, head: 'HEAD', pullRequest: null }
    })
    expect(runningNote).toContain("this conversation's worker is")
    expect(runningNote).toContain(
      'Unless `SOUL.md` has you do code work yourself, send code follow-ups on its work to it'
    )
    expect(runningNote).toContain(
      'handle quick questions yourself without messaging it (unless you are asked to tell it)'
    )
    expect(runningNote).not.toContain('local file edits')

    const unknownNote = botWorkTurnNote({ row, worker: null, workspace: null })
    expect(unknownNote).toContain(
      'Unless `SOUL.md` has you do code work yourself, send code follow-ups on its work to it'
    )
    expect(unknownNote).toContain('handle quick questions yourself')
    expect(unknownNote).not.toContain('local file edits')
  })
})

describe('BotWorkRecord.turnNote delta dedup', () => {
  it('suppresses unchanged state, resends once on state change, and resends after memo clear', async () => {
    const localRow: BotWorkRow = { ...row, host: 'local' }
    let worker: BotWorkWorker = {
      ...finishedRemoteWorker('repo-1::/home/me/app'),
      host: 'local',
      hostName: null,
      state: 'working',
      idle: false,
      settledAt: null
    }
    let workspaceName = 'app'
    const record = new BotWorkRecord({
      store: () =>
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: turnNote reads live and isOpenBatch only.
        ({
          live: async () => localRow,
          isOpenBatch: async (rows: readonly BotWorkRow[]) => rows.map(() => true),
          closeBatch: async () => 0
        }) as never,
      workers: async () => new Map([[localRow.dispatchId, worker]]),
      workspaces: () => async () => ({
        name: workspaceName,
        branch: null,
        head: 'HEAD',
        pullRequest: null
      }),
      conversationTitle: () => null,
      turnAddress: async () => ({ botId: 'bot-1', address: localRow.address })
    })
    const msg = {}
    const first = await record.turnNote('s-1', msg)
    expect(first).toContain('still working')
    expect(await record.turnNote('s-1', msg)).toBeNull()

    // State transition triggers exactly one resend.
    worker = { ...worker, state: 'completed', idle: true, settledAt: 10 }
    const changed = await record.turnNote('s-1', msg)
    expect(changed).toContain('idle')
    expect(await record.turnNote('s-1', msg)).toBeNull()

    // Workspace rename changes fingerprint and resends once.
    workspaceName = 'app-v2'
    expect(await record.turnNote('s-1', msg)).toContain('in app-v2')
    expect(await record.turnNote('s-1', msg)).toBeNull()

    // Memo clear (/compact or /clear) forces exactly one resend.
    record.clearTurnNoteMemo('s-1')
    expect(await record.turnNote('s-1', msg)).toContain('in app-v2')
    expect(await record.turnNote('s-1', msg)).toBeNull()
  })

  it('clears memo on definitive null, keeps memo on timeout, and resends on address/title/hostName/cliCommand changes', async () => {
    const localRow: BotWorkRow = { ...row, host: 'local' }
    let turnAddress: { botId: string; address: BotWorkRow['address'] } | null = {
      botId: 'bot-1',
      address: localRow.address
    }
    let liveRow: BotWorkRow | null = localRow
    let hangRead = false
    let cliCommand = 'orca'
    let worker: BotWorkWorker = {
      ...finishedRemoteWorker('repo-1::/home/me/app'),
      host: 'local',
      hostName: null,
      title: 'Fix bug A',
      state: 'working',
      idle: false,
      settledAt: null
    }
    const record = new BotWorkRecord({
      store: () =>
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: turnNote reads live and isOpenBatch only.
        ({
          live: async () => (hangRead ? new Promise<BotWorkRow | null>(() => {}) : liveRow),
          isOpenBatch: async (rows: readonly BotWorkRow[]) => rows.map(() => true),
          closeBatch: async () => 0
        }) as never,
      workers: async () => new Map([[localRow.dispatchId, worker]]),
      workspaces: () => async () => ({
        name: 'app',
        branch: null,
        head: 'HEAD',
        pullRequest: null
      }),
      conversationTitle: () => null,
      turnAddress: async () => turnAddress,
      cliCommand: () => cliCommand
    })
    const msg = {}

    expect(await record.turnNote('s-1', msg)).toContain('Fix bug A')
    expect(await record.turnNote('s-1', msg)).toBeNull()

    // Transient timeout preserves memo so the next unchanged turn stays suppressed.
    vi.useFakeTimers()
    try {
      hangRead = true
      const pending = record.turnNote('s-1', msg)
      await vi.advanceTimersByTimeAsync(BOT_WORK_NOTE_TIMEOUT_MS + 1)
      expect(await pending).toBeNull()
    } finally {
      hangRead = false
      vi.useRealTimers()
    }
    expect(await record.turnNote('s-1', msg)).toBeNull()

    // Definitive !turn clears memo so returning to the same worker resends.
    turnAddress = null
    expect(await record.turnNote('s-1', msg)).toBeNull()
    turnAddress = { botId: 'bot-1', address: localRow.address }
    expect(await record.turnNote('s-1', msg)).toContain('Fix bug A')
    expect(await record.turnNote('s-1', msg)).toBeNull()

    // Definitive null live row clears memo so reappearing worker resends.
    liveRow = null
    expect(await record.turnNote('s-1', msg)).toBeNull()
    liveRow = localRow
    expect(await record.turnNote('s-1', msg)).toContain('Fix bug A')
    expect(await record.turnNote('s-1', msg)).toBeNull()

    // Mutable rendered fields and turn.address each trigger exactly one resend.
    turnAddress = { botId: 'bot-1', address: { source: 'slack', externalId: 'dm-1' } }
    expect(await record.turnNote('s-1', msg)).toContain('Fix bug A')
    expect(await record.turnNote('s-1', msg)).toBeNull()

    worker = { ...worker, title: 'Fix bug B' }
    expect(await record.turnNote('s-1', msg)).toContain('Fix bug B')
    expect(await record.turnNote('s-1', msg)).toBeNull()

    worker = { ...worker, hostName: 'build-box-2' }
    expect(await record.turnNote('s-1', msg)).toContain('on build-box-2')
    expect(await record.turnNote('s-1', msg)).toBeNull()

    cliCommand = 'orca-alt'
    expect(await record.turnNote('s-1', msg)).toContain('orca-alt orchestration send')
    expect(await record.turnNote('s-1', msg)).toBeNull()
  })
})
