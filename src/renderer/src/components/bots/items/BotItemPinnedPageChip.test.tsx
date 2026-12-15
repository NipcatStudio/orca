// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAppStore } from '@/store'
import { publicRuntimeEnvironment } from '@/runtime/rpc/testing/paired-runtime-environment-test-fixture'
import { canOpenRemoteLinkInWorkspaceBrowser } from '@/lib/browser/workspace/workspace-browser-route-eligibility'
import { openWorkspaceBrowserTab } from '@/lib/browser/workspace/workspace-browser-tab-open'
import { makeFolderWorkspace } from '@/store/folder-workspaces/folder-workspace.test-fixture'
import { getDefaultSettings } from '../../../../../shared/orca-profiles/constants'
import type { Bot } from '../../../../../shared/bot-types'
import { makeTestBotItem } from '../../../../../shared/bots/bot-item.test-fixture'
import { BotItemPinnedChatBar } from './BotItemPinnedChatBar'
import { BotItemPinnedPageChip } from './BotItemPinnedPageChip'
import type { BotItemFileContext } from './bot-item-file-open'

const { openBotItemPinnedFile, openRoutedHttpLink, showBrowserOpenFailure } = vi.hoisted(() => ({
  openBotItemPinnedFile: vi.fn(() => true),
  openRoutedHttpLink: vi.fn(),
  showBrowserOpenFailure: vi.fn()
}))

vi.mock('./bot-item-file-open', () => ({ openBotItemPinnedFile }))
vi.mock('./bot-item-link-opened', () => ({ useBotItemLinkOpened: () => null }))
vi.mock('@/lib/browser/navigation/http-link-destinations', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, openRoutedHttpLink }
})
vi.mock('@/lib/browser/workspace/workspace-browser-open-failure-toast', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, showBrowserOpenFailure }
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
const REMOTE_BOT = { hostId: 'runtime:env-1' as const, folderWorkspaceId: 'fw-remote' }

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

const initialStore = useAppStore.getState()

function selectDestination(chip: HTMLElement, name: string) {
  fireEvent.contextMenu(chip)
  fireEvent.click(screen.getByRole('menuitem', { name }))
}

function renderBar(item: ReturnType<typeof makeTestBotItem>, withChat = false) {
  return render(
    <BotItemPinnedChatBar
      bot={BOT}
      item={item}
      chat={{
        sessionId: 'current',
        isHome: false,
        gone: false,
        originalChat: { sessionId: 'previous', title: 'Earlier', isHome: false, gone: false }
      }}
      hasChat={withChat}
      title="Review"
      fieldLabel="Chat"
      lanes={[]}
      deleted={false}
      fileContext={FILE_CONTEXT}
    />
  )
}

beforeEach(() => {
  useAppStore.setState({
    activeView: 'tasks',
    activeWorktreeId: null,
    activeWorkspaceExecutionHostId: null,
    folderWorkspaces: [makeFolderWorkspace({ id: 'fw-1', folderPath: '/bots/reviewer' })]
  })
})

afterEach(() => {
  cleanup()
  localStorage.removeItem('orca.bots.itemPinnedOrder')
  openBotItemPinnedFile.mockClear()
  openRoutedHttpLink.mockClear()
  showBrowserOpenFailure.mockClear()
  useAppStore.setState(initialStore)
})

it('persists a drag across remounts and restores missing chips without duplicates or unknown entries', () => {
  const item = makeTestBotItem(39, { links: [{ kind: 'file', ref: 'board.html' }] })
  localStorage.setItem('orca.bots.itemPinnedOrder', '["page","unknown","page"]')
  const bar = renderBar(item, true)
  const buttons = () => screen.getAllByRole('button').map((button) => button.textContent)
  expect(buttons()).toEqual(['board.html', 'Review', 'Original chat'])
  const page = screen.getByRole('button', { name: 'board.html' })
  const chat = screen.getByRole('button', { name: /Review/ })
  for (const chip of [page, chat]) {
    expect(chip.classList.contains('w-fit')).toBe(true)
    expect(chip.classList.contains('flex-1')).toBe(false)
  }
  const original = screen.getByRole('button', { name: 'View original chat' })
  const dataTransfer = new DataTransfer()
  fireEvent.dragStart(original, { dataTransfer })
  fireEvent.dragOver(page, { dataTransfer })
  fireEvent.drop(page, { dataTransfer })
  expect(buttons()).toEqual(['Original chat', 'board.html', 'Review'])
  bar.unmount()
  renderBar(item, true)
  expect(buttons()).toEqual(['Original chat', 'board.html', 'Review'])
})

it('keeps a usable order when storage is corrupt and writes fail', () => {
  localStorage.setItem('orca.bots.itemPinnedOrder', '{')
  renderBar(makeTestBotItem(38), true)
  const [chat, original] = screen.getAllByRole('button')
  expect(chat.textContent).toBe('Review')
  const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
    throw new Error('Quota exceeded')
  })
  try {
    const dataTransfer = new DataTransfer()
    fireEvent.dragStart(chat, { dataTransfer })
    fireEvent.dragOver(original, { dataTransfer })
    fireEvent.drop(original, { dataTransfer })
    expect(screen.getAllByRole('button')[0].textContent).toBe('Original chat')
  } finally {
    write.mockRestore()
  }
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
  renderBar(item)
  const chip = screen.getByRole('button', { name: 'board.html' })
  fireEvent.click(chip)
  expect(openBotItemPinnedFile).toHaveBeenCalledWith('board.html', FILE_CONTEXT, 'orca')
  selectDestination(chip, 'Open in system browser')
  expect(openBotItemPinnedFile).toHaveBeenLastCalledWith('board.html', FILE_CONTEXT, 'system')
})

it('opens a page url from the bot folder in Orca browser', () => {
  const item = makeTestBotItem(42, {
    links: [
      { kind: 'file', ref: 'notes.md' },
      { kind: 'url', ref: 'https://docs.example.com/guide/' }
    ]
  })
  renderBar(item)
  const chip = screen.getByRole('button', { name: 'docs.example.com/guide' })
  fireEvent.click(chip)
  expect(openRoutedHttpLink).toHaveBeenCalledWith('https://docs.example.com/guide/', {
    worktreeId: 'folder:fw-1',
    sourceOwner: { kind: 'local' },
    forceDestination: 'orca'
  })
  selectDestination(chip, 'Open in system browser')
  expect(openRoutedHttpLink).toHaveBeenLastCalledWith('https://docs.example.com/guide/', {
    worktreeId: 'folder:fw-1',
    sourceOwner: { kind: 'local' },
    forceDestination: 'system'
  })
  selectDestination(chip, 'Open in Orca browser')
  expect(openRoutedHttpLink).toHaveBeenLastCalledWith(
    'https://docs.example.com/guide/',
    expect.objectContaining({ forceDestination: 'orca' })
  )
})

it('keeps a remote bot page off the active local workspace and reports the refusal', () => {
  useAppStore.setState({
    activeView: 'terminal',
    activeWorktreeId: 'wt-local',
    activeWorkspaceExecutionHostId: 'local'
  })
  render(
    <BotItemPinnedPageChip
      bot={REMOTE_BOT}
      page={{
        kind: 'web',
        url: 'http://localhost:5173/board',
        label: 'localhost:5173/board',
        tip: 'localhost'
      }}
      fileContext={undefined}
    />
  )
  const chip = screen.getByRole('button')
  fireEvent.click(chip)
  selectDestination(chip, 'Open in system browser')
  expect(openRoutedHttpLink).not.toHaveBeenCalled()
  expect(showBrowserOpenFailure).toHaveBeenCalledWith(expect.any(Error))
})

it('refuses remote loopback on an SSH deployment browsing from This device even with in-app links', async () => {
  const createBrowserTab = vi.fn()
  const settings = {
    ...getDefaultSettings('/tmp/mock-home'),
    openLinksInApp: true,
    browserSshWorkspaceRoutingEnabled: true
  }
  useAppStore.setState({
    settings: {
      ...settings,
      browserSshWorkspaceRoutingDisabledTargetIds: ['ssh-1']
    },
    runtimeEnvironments: [
      publicRuntimeEnvironment({
        id: 'env-1',
        orcadDeployment: {
          kind: 'ssh',
          sshTargetId: 'ssh-1',
          sshTargetGeneration: 1,
          localPort: 6768,
          remotePort: 6768
        }
      })
    ],
    folderWorkspaces: [
      makeFolderWorkspace({ id: 'fw-remote', executionHostId: REMOTE_BOT.hostId })
    ],
    createBrowserTab
  })
  const workspaceId = 'folder:fw-remote'
  const url = 'http://localhost:5173/board'
  const canOpen = (link: string) =>
    canOpenRemoteLinkInWorkspaceBrowser(
      useAppStore.getState(),
      workspaceId,
      {
        kind: 'runtime',
        runtimeEnvironmentId: 'env-1'
      },
      link
    )
  expect(canOpen('https://example.com/board')).toBe(true)
  expect(canOpen('http://127.0.0.1:5173/board')).toBe(false)
  expect(canOpen('http://[::1]:5173/board')).toBe(false)
  const { getByRole } = render(
    <BotItemPinnedPageChip
      bot={REMOTE_BOT}
      page={{ kind: 'web', url, label: 'Board', tip: url }}
      fileContext={undefined}
    />
  )
  fireEvent.click(getByRole('button'))
  selectDestination(getByRole('button'), 'Open in system browser')
  selectDestination(getByRole('button'), 'Open in Orca browser')
  expect(showBrowserOpenFailure).toHaveBeenCalledTimes(3)
  expect(openRoutedHttpLink).not.toHaveBeenCalled()
  expect(showBrowserOpenFailure).toHaveBeenCalledWith(expect.any(Error))
  await expect(
    openWorkspaceBrowserTab({
      workspaceId,
      url,
      intent: { kind: 'url' },
      expectedRuntimeEnvironmentId: 'env-1',
      allowSshDeviceBrowser: true
    })
  ).rejects.toMatchObject({ display: { code: 'browser_unavailable' } })
  expect(createBrowserTab).not.toHaveBeenCalled()
  useAppStore.setState({ settings })
  expect(canOpen(url)).toBe(true)
})
