// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from '@testing-library/react'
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

const { handleBotItemFileLinkClick, openRoutedHttpLink, showBrowserOpenFailure } = vi.hoisted(
  () => ({
    handleBotItemFileLinkClick: vi.fn(() => true),
    openRoutedHttpLink: vi.fn(),
    showBrowserOpenFailure: vi.fn()
  })
)

vi.mock('./bot-item-file-open', () => ({ handleBotItemFileLinkClick }))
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
  handleBotItemFileLinkClick.mockClear()
  openRoutedHttpLink.mockClear()
  showBrowserOpenFailure.mockClear()
  useAppStore.setState(initialStore)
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

it('opens a page url from the bot folder in Orca browser', () => {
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
  expect(openRoutedHttpLink).toHaveBeenCalledWith('https://docs.example.com/guide/', {
    worktreeId: 'folder:fw-1',
    sourceOwner: { kind: 'local' },
    forceDestination: 'orca'
  })
})

it('keeps a remote bot page off the active local workspace and reports the refusal', () => {
  useAppStore.setState({
    activeView: 'terminal',
    activeWorktreeId: 'wt-local',
    activeWorkspaceExecutionHostId: 'local'
  })
  const { container } = render(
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
  const chip = container.querySelector<HTMLButtonElement>('[data-bot-item-pinned-page]')
  expect(chip).not.toBeNull()
  if (!chip) {
    return
  }
  fireEvent.click(chip)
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
