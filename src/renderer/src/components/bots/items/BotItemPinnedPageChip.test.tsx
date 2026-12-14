// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Bot } from '../../../../../shared/bot-types'
import { makeTestBotItem } from '../../../../../shared/bots/bot-item.test-fixture'
import { BotItemPinnedChatBar } from './BotItemPinnedChatBar'
import type { BotItemFileContext } from './bot-item-file-open'

const { handleBotItemFileLinkClick, openAppHttpLink } = vi.hoisted(() => ({
  handleBotItemFileLinkClick: vi.fn(() => true),
  openAppHttpLink: vi.fn(() => 'orca')
}))

vi.mock('./bot-item-file-open', () => ({ handleBotItemFileLinkClick }))
vi.mock('./bot-item-link-opened', () => ({ useBotItemLinkOpened: () => null }))
vi.mock('@/lib/browser/navigation/app-http-link-open', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, openAppHttpLink }
})

const BOT: Bot = {
  id: 'bot-1',
  name: 'Reviewer',
  hostId: 'local',
  folder: 'reviewer',
  folderWorkspaceId: 'fw-1',
  agent: 'codex',
  avatar: null,
  paused: false,
  permissionMode: 'ask',
  notifications: { needsPermission: true, taskComplete: true, couldNotFinish: true },
  members: [],
  slack: null,
  chatSessionId: null,
  linear: null,
  github: null,
  createdAt: 1,
  updatedAt: 1
}

const FILE_CONTEXT: BotItemFileContext = {
  fileLinkContext: {
    worktreeId: 'folder:fw-1',
    worktreePath: '/bots/reviewer',
    runtimeEnvironmentId: null
  },
  runtimeContext: {
    worktreeId: 'folder:fw-1',
    worktreePath: '/bots/reviewer',
    target: { kind: 'local' }
  }
}

function renderBar(item: ReturnType<typeof makeTestBotItem>) {
  return render(
    <BotItemPinnedChatBar
      bot={BOT}
      item={item}
      chat={{ sessionId: null, isHome: false, gone: false }}
      hasChat={false}
      title=""
      fieldLabel="Chat"
      lanes={[]}
      deleted={false}
      fileContext={FILE_CONTEXT}
    />
  )
}

afterEach(() => {
  cleanup()
  handleBotItemFileLinkClick.mockClear()
  openAppHttpLink.mockClear()
})

it('renders no pinned bar without chat, page link, or lane move', () => {
  const { container } = renderBar(makeTestBotItem(40))
  expect(container.querySelector('[data-bot-item-pinned-chat-bar]')).toBeNull()
})

it('pins the newest html page and opens it in Orca browser', () => {
  const item = makeTestBotItem(41, {
    links: [
      { kind: 'url', ref: 'https://docs.example.com/guide' },
      { kind: 'file', ref: 'board.html' }
    ]
  })
  const { container } = renderBar(item)
  const chip = container.querySelector<HTMLButtonElement>('[data-bot-item-pinned-page]')
  expect(chip).not.toBeNull()
  if (!chip) {
    return
  }
  expect(chip.textContent).toContain('board.html')
  fireEvent.click(chip)
  expect(handleBotItemFileLinkClick).toHaveBeenCalledWith(
    'board.html',
    FILE_CONTEXT,
    expect.anything(),
    null,
    { explicitDestination: 'orca-browser' }
  )
})

it('falls back to a page url and opens it in Orca browser', () => {
  const item = makeTestBotItem(42, {
    links: [
      { kind: 'file', ref: 'notes.md' },
      { kind: 'url', ref: 'https://docs.example.com/guide/' }
    ]
  })
  const { container } = renderBar(item)
  const chip = container.querySelector<HTMLButtonElement>('[data-bot-item-pinned-page]')
  expect(chip).not.toBeNull()
  if (!chip) {
    return
  }
  expect(chip.textContent).toContain('docs.example.com/guide')
  fireEvent.click(chip)
  expect(openAppHttpLink).toHaveBeenCalledWith('https://docs.example.com/guide/', {
    event: expect.anything(),
    destination: 'orca'
  })
})
