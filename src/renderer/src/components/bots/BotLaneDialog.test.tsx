// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { makeTestBot } from '../../../../shared/bots/bot.test-fixture'
import type { BotLaneView } from '../../../../shared/bots/bot-lanes'
import { BotLaneDialog } from './BotLaneDialog'
import { updateBotLaneRpc } from './use-bot-lanes'

vi.mock('./use-bot-lanes', () => ({
  createBotLaneRpc: vi.fn(),
  updateBotLaneRpc: vi.fn(async () => ({}))
}))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const bot = makeTestBot({ id: 'bot-1', agent: 'antigravity' })

const baseLane: BotLaneView = {
  id: 'lane-1',
  botId: bot.id,
  homeOf: 'owner',
  slug: 'release-ops',
  name: 'Release Ops',
  purpose: 'Coordinate release checks',
  charterRevision: 1,
  currentChatId: 'chat-1',
  currentSessionId: 'chat-1',
  activeAgent: 'codex',
  activeModel: 'gpt-5.4',
  matchesDefaults: false,
  state: 'active',
  sortOrder: 1,
  version: 1,
  createdAt: 1,
  updatedAt: 1
}

describe('BotLaneDialog engine drift notice', () => {
  it('renders active vs configured engine drift notice and submits resetIfChanged when checked', async () => {
    const onClose = vi.fn()
    render(
      <TooltipProvider>
        <BotLaneDialog bot={bot} mode={{ kind: 'edit', lane: baseLane }} onClose={onClose} />
      </TooltipProvider>
    )

    const notice = screen.getByTestId('lane-engine-drift-notice')
    expect(notice.textContent).toContain('Codex (gpt-5.4)')
    expect(notice.textContent).toContain('Antigravity')

    const switchCheckbox = screen.getByRole('checkbox', {
      name: /Start a new session on lane defaults when saving/i
    })
    expect(switchCheckbox.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(switchCheckbox)
    expect(switchCheckbox.getAttribute('aria-checked')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(updateBotLaneRpc).toHaveBeenCalledWith(
        bot,
        'release-ops',
        expect.objectContaining({ resetIfChanged: true })
      )
    )
  })

  it('hides drift notice when active session matches configured defaults', () => {
    const alignedLane: BotLaneView = {
      ...baseLane,
      activeAgent: 'antigravity',
      activeModel: null,
      matchesDefaults: true
    }
    render(
      <TooltipProvider>
        <BotLaneDialog bot={bot} mode={{ kind: 'edit', lane: alignedLane }} onClose={() => {}} />
      </TooltipProvider>
    )
    expect(screen.queryByTestId('lane-engine-drift-notice')).toBeNull()
  })

  it('detects drift against inherited Bot pinned model and warns without killing an active busy session', async () => {
    const pinnedBot = makeTestBot({
      id: 'bot-1',
      agent: 'codex',
      launch: { model: 'gpt-5.4' }
    })
    const busyDriftedLane: BotLaneView = {
      ...baseLane,
      activeAgent: 'codex',
      activeModel: 'gpt-5-mini',
      activeSessionBusy: true,
      matchesDefaults: false
    }
    vi.mocked(updateBotLaneRpc).mockResolvedValueOnce({
      ...busyDriftedLane,
      resetDeferredBusy: true
    })

    const onClose = vi.fn()
    render(
      <TooltipProvider>
        <BotLaneDialog
          bot={pinnedBot}
          mode={{ kind: 'edit', lane: busyDriftedLane }}
          onClose={onClose}
        />
      </TooltipProvider>
    )

    const notice = screen.getByTestId('lane-engine-drift-notice')
    expect(notice.textContent).toContain('Codex (gpt-5-mini)')
    expect(notice.textContent).toContain('Codex (gpt-5.4)')
    expect(screen.getByTestId('lane-engine-drift-busy-hint').textContent).toContain(
      'currently running'
    )

    fireEvent.click(
      screen.getByRole('checkbox', {
        name: /Start a new session on lane defaults when saving/i
      })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(updateBotLaneRpc).toHaveBeenCalledWith(
        pinnedBot,
        'release-ops',
        expect.objectContaining({ resetIfChanged: true })
      )
    )
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
