import { BOT_WORK_CHOICE_DEFAULTS } from '#shared/bots/settings/bot-work-choices'
import { botWorkChoiceTexts } from '#shared/bots/settings/bot-work-choice-texts'
import { describe, expect, it, vi } from 'vitest'
import {
  createNipcatBotFocusPolicy,
  currentNipcatBotFocusEnabled,
  runWithNipcatBotFocus
} from './nipcat-bot-focus-policy'
import {
  applyNipcatBotFocusRulesBlock,
  focusUnansweredQuestionNote,
  NIPCAT_NEEDS_YOU_HARD_BOUNDARY_RULE,
  reconcileNipcatFallbackRulesBlock,
  shouldIncludeWindowsSandboxCliRule,
  stripNipcatBotFocusRulesBlock
} from './nipcat-bot-focus-rules'
import { filterNipcatWorkRows } from './nipcat-bot-work-scope'
import {
  botWorkTurnNoteFingerprint,
  createNipcatWorkNoteGate,
  type BotWorkTurnNoteDetail
} from './nipcat-bot-work-note'
import { botUnansweredQuestionNote } from './turns/bot-unanswered-question-note'
import type { BotWorkRow } from './work/bot-work-store'

describe('nipcat-bot-focus-policy', () => {
  it('increments epoch only on actual toggle and pins snapshots per async turn', async () => {
    const policy = createNipcatBotFocusPolicy(true)
    const events: { enabled: boolean; epoch: number }[] = []
    const off = policy.onChange((snap) => events.push(snap))

    expect(policy.snapshot()).toEqual({ enabled: true, epoch: 0 })
    expect(policy.sync({ nipcatBotFocusEnabled: true })).toBe(false)
    expect(policy.snapshot().epoch).toBe(0)

    const pinned = policy.snapshot()
    const observed = await runWithNipcatBotFocus(pinned, async () => {
      expect(currentNipcatBotFocusEnabled(false)).toBe(true)
      expect(policy.sync({ nipcatBotFocusEnabled: false })).toBe(true)
      // Mid-turn snapshot remains pinned to ON even after policy flips to OFF.
      return currentNipcatBotFocusEnabled(false)
    })
    expect(observed).toBe(true)
    expect(policy.snapshot()).toEqual({ enabled: false, epoch: 1 })
    expect(events).toEqual([{ enabled: false, epoch: 1 }])
    off()
  })
})

describe('nipcat-bot-focus-rules', () => {
  it('evaluates Win32 Antigravity rule deterministically regardless of host platform', () => {
    expect(shouldIncludeWindowsSandboxCliRule('win32', 'antigravity', true)).toBe(false)
    expect(shouldIncludeWindowsSandboxCliRule('win32', 'antigravity', false)).toBe(true)
    expect(shouldIncludeWindowsSandboxCliRule('win32', 'codex', true)).toBe(true)
    expect(shouldIncludeWindowsSandboxCliRule('win32', 'claude', true)).toBe(true)
    expect(shouldIncludeWindowsSandboxCliRule('linux', 'antigravity', false)).toBe(false)
    expect(shouldIncludeWindowsSandboxCliRule('darwin', 'codex', false)).toBe(false)
  })

  it('appends and strips the Needs you hard boundary cleanly with byte-exact OFF parity', () => {
    const base = 'Base rules block'
    expect(applyNipcatBotFocusRulesBlock(base, { enabled: false, itemsUiReady: true })).toBe(base)
    expect(applyNipcatBotFocusRulesBlock(base, { enabled: true, itemsUiReady: false })).toBe(base)

    const on = applyNipcatBotFocusRulesBlock(base, { enabled: true, itemsUiReady: true })
    expect(on).toContain(NIPCAT_NEEDS_YOU_HARD_BOUNDARY_RULE)
    expect(
      applyNipcatBotFocusRulesBlock(base, { enabled: true, itemsUiReady: true, questions: 'chat' })
    ).toBe(base)
    expect(applyNipcatBotFocusRulesBlock(on, { enabled: true, itemsUiReady: true })).toBe(on)
    expect(stripNipcatBotFocusRulesBlock(on)).toBe(base)
    expect(reconcileNipcatFallbackRulesBlock(on, { enabled: false, itemsUiReady: true })).toBe(base)
    expect(reconcileNipcatFallbackRulesBlock(base, { enabled: true, itemsUiReady: true })).toBe(on)
  })

  it('suppresses 5th-turn text when ON while preserving native personTurns counting across OFF', () => {
    const noteText = botWorkChoiceTexts(BOT_WORK_CHOICE_DEFAULTS).questions.unanswered('orca')
    const counts = new Map<string, number>()
    for (let turn = 1; turn <= 4; turn += 1) {
      const note = focusUnansweredQuestionNote(
        botUnansweredQuestionNote(counts, 's1', true, undefined, noteText),
        false
      )
      expect(note?.text).toBe('')
      expect(note?.turns).toBe(String(turn))
      note?.given()
    }
    // Turn 5 with ON: text hidden, counter still advances to 5.
    const turn5 = focusUnansweredQuestionNote(
      botUnansweredQuestionNote(counts, 's1', true, undefined, noteText),
      true
    )
    expect(turn5?.text).toBe('')
    expect(turn5?.turns).toBe('5')
    turn5?.given()

    // Turns 6..9 ON, Turn 10 OFF: fires naturally on turn 10.
    for (let turn = 6; turn <= 9; turn += 1) {
      const note = focusUnansweredQuestionNote(
        botUnansweredQuestionNote(counts, 's1', true, undefined, noteText),
        true
      )
      note?.given()
    }
    const turn10 = focusUnansweredQuestionNote(
      botUnansweredQuestionNote(counts, 's1', true, undefined, noteText),
      false
    )
    expect(turn10?.turns).toBe('10')
    expect(turn10?.text).toContain('--status needs-you')
  })
})

describe('nipcat-bot-work-scope', () => {
  const row = (source: BotWorkRow['address']['source'], externalId: string): BotWorkRow =>
    ({
      rowId: `${source}:${externalId}`,
      botId: 'bot-1',
      dispatchId: `disp-${externalId}`,
      taskId: `task-${externalId}`,
      host: { kind: 'local' },
      askedInApp: false,
      address: { source, externalId }
    }) as unknown as BotWorkRow

  it('keeps all rows when unfiltered, returns empty on empty set, and filters non-chat + sibling rows', () => {
    const rows = [row('chat', 'chat-a'), row('chat', 'chat-b'), row('slack', 'chat-a')]
    expect(filterNipcatWorkRows(rows)).toBe(rows)
    expect(filterNipcatWorkRows(rows, new Set())).toEqual([])
    const filtered = filterNipcatWorkRows(rows, new Set(['chat-a']))
    expect(filtered.map((r) => r.rowId)).toEqual(['chat:chat-a'])
  })
})

describe('nipcat-bot-work-note delivery gate', () => {
  const detail = (
    text: string,
    dispatchId = 'd1'
  ): Extract<BotWorkTurnNoteDetail, { kind: 'note' }> => ({
    kind: 'note',
    text,
    fingerprint: botWorkTurnNoteFingerprint(
      {
        row: {
          address: { source: 'chat', externalId: 'c1' },
          dispatchId
        } as unknown as BotWorkRow,
        worker: null
      },
      text
    )
  })

  it('commits only on delivery confirmation and handles timeout, empty, uncertain, unrun, compaction, and OFF', () => {
    const policy = createNipcatBotFocusPolicy(true)
    const gate = createNipcatWorkNoteGate(policy)
    const snap = () => policy.snapshot()
    const noteA = detail('[Orca: worker d1 working]', 'd1')

    // Uncommitted prepare does not suppress retry if turn was canceled before delivery.
    const p1 = gate.prepare('s1', noteA, snap(), 'm1')
    expect(p1.text).toBe(noteA.text)
    const p2 = gate.prepare('s1', noteA, snap(), 'm2')
    expect(p2.text).toBe(noteA.text)

    // Once committed, identical fingerprint is suppressed.
    gate.commit(p2.delivery)
    expect(gate.prepare('s1', noteA, snap(), 'm3').text).toBeNull()

    // Timeout preserves confirmed memo.
    expect(gate.prepare('s1', { kind: 'timed-out' }, snap(), 'm4').text).toBeNull()
    expect(gate.prepare('s1', noteA, snap(), 'm5').text).toBeNull()

    // Unrun of a different message does not roll back m2, but unrun of m2 does.
    gate.unrun('s1', 'm1')
    expect(gate.prepare('s1', noteA, snap(), 'm6').text).toBeNull()
    gate.unrun('s1', 'm2')
    const p7 = gate.prepare('s1', noteA, snap(), 'm7')
    expect(p7.text).toBe(noteA.text)
    gate.commit(p7.delivery)

    // Uncertain forces resend on next turn.
    gate.uncertain('s1')
    const p8 = gate.prepare('s1', noteA, snap(), 'm8')
    expect(p8.text).toBe(noteA.text)
    gate.commit(p8.delivery)

    // Compaction / invalidation bumps generation; stale commit is ignored.
    const p9 = gate.prepare('s1', detail('[Orca: worker d2]', 'd2'), snap(), 'm9')
    gate.invalidate('s1')
    gate.commit(p9.delivery)
    expect(gate.prepare('s1', detail('[Orca: worker d2]', 'd2'), snap(), 'm10').text).toBe(
      '[Orca: worker d2]'
    )

    // Explicit empty clears memo so re-appearing work sends again.
    const p11 = gate.prepare('s1', noteA, snap(), 'm11')
    gate.commit(p11.delivery)
    expect(gate.prepare('s1', { kind: 'empty' }, snap(), 'm12').text).toBeNull()
    expect(gate.prepare('s1', noteA, snap(), 'm13').text).toBe(noteA.text)

    // OFF always passes raw note without suppressing or mutating memo.
    policy.sync({ nipcatBotFocusEnabled: false })
    expect(gate.prepare('s1', noteA, snap(), 'm14').text).toBe(noteA.text)
    expect(gate.prepare('s1', noteA, snap(), 'm15').text).toBe(noteA.text)

    gate.dispose()
    expect(vi.fn()).toBeDefined()
  })
})
