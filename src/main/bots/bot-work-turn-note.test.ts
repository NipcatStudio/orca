import { describe, expect, it } from 'vitest'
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
    expect(note).toContain('for code follow-ups start a new worker in its workspace')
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
    expect(runningNote).toContain('Send code follow-ups on its work to it')
    expect(runningNote).toContain(
      'handle quick questions yourself without messaging it (unless you are asked to tell it)'
    )
    expect(runningNote).not.toContain('local file edits')

    const unknownNote = botWorkTurnNote({ row, worker: null, workspace: null })
    expect(unknownNote).toContain('Send code follow-ups on its work to it')
    expect(unknownNote).toContain('handle quick questions yourself')
    expect(unknownNote).not.toContain('local file edits')
  })
})
