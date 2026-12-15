import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import { useAppStore } from '@/store'
import { makeFolderWorkspace } from '@/store/folder-workspaces/folder-workspace.test-fixture'
import { fixtureCos } from '@/component-fixtures/fixture-bot-panel'
import { statUserOpenedPath } from '@/lib/files/access/user-opened-local-path'
import { revealInFileManager } from '@/lib/files/os-open/reveal-in-file-manager'
import { readHostBots } from '@/lib/bot-catalog-snapshot'
import { callHostRoute } from '@/runtime/rpc/calls/host-route-call'
import { openLocalBrowserLink } from '@/lib/browser/navigation/browser-link-open'
import { openDetectedFolder } from '@/components/terminal-pane/links/files/terminal-folder-open'
import { openLinkedFileInEditor } from '@/components/terminal-pane/links/files/terminal-file-link-editor-open'
import {
  openRuntimeFileWithDefaultApp,
  downloadRuntimeFileToClient
} from '@/runtime/files/reads/runtime-file-default-app-open'
import type { LinkActionRequest } from '@/components/link-actions/link-action-request'
import { PATH_OUTSIDE_ALLOWED_DIRECTORIES } from '../../../../../shared/file-access/local-file-access'
import { botItemPinnedPage } from '../../../../../shared/bots/bot-item-pinned-page'
import {
  botItemFilePath,
  handleBotItemFileLinkClick,
  openBotItemPinnedFile,
  type BotItemFileContext,
  type BotItemFileLinkClickEvent
} from './bot-item-file-open'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), info: vi.fn(), warning: vi.fn() } }))
vi.mock('@/lib/files/access/user-opened-local-path', () => ({ statUserOpenedPath: vi.fn() }))
vi.mock('@/lib/files/os-open/reveal-in-file-manager', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, revealInFileManager: vi.fn(async () => true) }
})
vi.mock('@/lib/bot-catalog-snapshot', () => ({ readHostBots: vi.fn(() => []) }))
vi.mock('@/runtime/rpc/calls/host-route-call', () => ({ callHostRoute: vi.fn() }))
vi.mock('@/runtime/rpc/compatibility/runtime-capability-proof', () => ({
  runtimeEnvironmentSupportsCapability: vi.fn(async () => true)
}))
vi.mock('@/lib/browser/navigation/browser-link-open', () => ({
  openLocalBrowserLink: vi.fn(async () => ({ status: 'opened' }))
}))
vi.mock('@/components/terminal-pane/links/files/terminal-folder-open', () => ({
  openDetectedFolder: vi.fn()
}))
vi.mock('@/components/terminal-pane/links/files/terminal-file-link-editor-open', () => ({
  isExplicitEditorScopeKept: vi.fn(() => true),
  openLinkedFileInEditor: vi.fn(() => 'tab-opened')
}))
vi.mock('@/runtime/files/reads/runtime-file-default-app-open', () => ({
  openRuntimeFileWithDefaultApp: vi.fn(async () => true),
  downloadRuntimeFileToClient: vi.fn()
}))

const LOCAL_CTX: BotItemFileContext = {
  fileLinkContext: {
    worktreeId: 'folder:fw-cos',
    worktreePath: '/bots/cos',
    runtimeEnvironmentId: null,
    sourceTabId: 'tab-cos'
  },
  runtimeContext: {
    worktreeId: 'folder:fw-cos',
    worktreePath: '/bots/cos',
    target: { kind: 'local' }
  }
}

const REMOTE_CTX: BotItemFileContext = {
  fileLinkContext: {
    worktreeId: 'folder:fw-remote',
    worktreePath: '/srv/bots/cos',
    runtimeEnvironmentId: 'paired-studio',
    sourceTabId: 'tab-remote'
  },
  runtimeContext: {
    worktreeId: 'folder:fw-remote',
    worktreePath: '/srv/bots/cos',
    target: { kind: 'environment', environmentId: 'paired-studio' }
  }
}

function makeClickEvent(
  overrides: Partial<{
    button: number
    metaKey: boolean
    ctrlKey: boolean
    shiftKey: boolean
    altKey: boolean
    detail: number
    clientX: number
    clientY: number
  }> = {}
): BotItemFileLinkClickEvent {
  return {
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    detail: 1,
    clientX: 40,
    clientY: 80,
    currentTarget: {
      isConnected: false,
      focus: vi.fn(),
      getBoundingClientRect: () => DOMRect.fromRect({ x: 10, y: 0, width: 80, height: 20 })
    },
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...overrides
  }
}

const flush = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((r) => setTimeout(r, 0))
}

const initialState = useAppStore.getState()
const openFilePathMock = vi.fn(async () => true)

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Orca' })
  vi.stubGlobal('window', {
    ...globalThis.window,
    api: { shell: { openFilePath: openFilePathMock } }
  })
  useAppStore.setState({
    ...initialState,
    folderWorkspaces: [
      makeFolderWorkspace({
        id: 'fw-cos',
        name: 'CoS',
        folderPath: '/bots/cos',
        executionHostId: 'local'
      }),
      makeFolderWorkspace({
        id: 'fw-remote',
        name: 'Remote CoS',
        folderPath: '/srv/bots/cos',
        executionHostId: 'runtime:paired-studio'
      })
    ]
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  useAppStore.setState(initialState)
})

describe('handleBotItemFileLinkClick invariants', () => {
  it('refuses unlisted absolute files and invalid paths even in explicit item links', () => {
    const request = vi.fn()
    const host = { request, rootRef: { current: null } }

    const badPaths = [
      '../secret.html',
      '/bots/cos/../../etc/hosts',
      'Z:\\reports\\..\\escape.html',
      'http://localhost/report.html',
      'file:///tmp/demo.html',
      '\\\\server\\share\\demo.html',
      'Z:relative.html',
      '/bad\0name.html',
      '/reports/'
    ]
    const context: BotItemFileContext = {
      ...LOCAL_CTX,
      itemLinks: badPaths.map((ref) => ({ kind: 'file', ref }))
    }
    for (const badPath of [...badPaths, '/etc/hosts']) {
      handleBotItemFileLinkClick(badPath, context, makeClickEvent(), host)
    }

    expect(request).not.toHaveBeenCalled()
    expect(statUserOpenedPath).not.toHaveBeenCalled()
    expect(openLocalBrowserLink).not.toHaveBeenCalled()
    expect(openLinkedFileInEditor).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(badPaths.length + 1)
  })

  it('refuses a paired item if its link context lost the host', () => {
    const ref = '/srv/reports/demo.html'
    const mismatched: BotItemFileContext = {
      ...REMOTE_CTX,
      fileLinkContext: { ...REMOTE_CTX.fileLinkContext, runtimeEnvironmentId: null },
      itemLinks: [{ kind: 'file', ref }]
    }
    expect(openBotItemPinnedFile(ref, mismatched, 'system')).toBe(false)
    expect(statUserOpenedPath).not.toHaveBeenCalled()
    expect(openFilePathMock).not.toHaveBeenCalled()
  })

  it('produces standard local HTML, remote paired HTML, and non-HTML popover actions', () => {
    const requests: LinkActionRequest[] = []
    const host = {
      request: (req: LinkActionRequest) => requests.push(req),
      rootRef: { current: null }
    }

    handleBotItemFileLinkClick('report.html', LOCAL_CTX, makeClickEvent(), host)
    handleBotItemFileLinkClick('report.html', REMOTE_CTX, makeClickEvent(), host)
    handleBotItemFileLinkClick('notes.md', LOCAL_CTX, makeClickEvent(), host)
    handleBotItemFileLinkClick('notes.md', REMOTE_CTX, makeClickEvent(), host)

    const [localHtml, remoteHtml, localMd, remoteMd] = requests

    expect(localHtml.primary.label).toBe('System Browser')
    expect(localHtml.alternate?.label).toBe('Orca Browser')
    expect((localHtml.secondaryActions ?? []).map((a) => a.label)).toEqual(['Reveal in Finder'])

    expect(remoteHtml.primary.label).toBe('Orca Browser')
    expect(remoteHtml.primary.external).toBe(false)
    expect(remoteHtml.alternate?.label).toBe('Download & open with default app')
    expect((remoteHtml.secondaryActions ?? []).map((a) => a.label)).toEqual(['Download…'])

    expect(localMd.primary.label).toBe('Open file')
    expect(localMd.alternate?.label).toBe('Open with default app')
    expect((localMd.secondaryActions ?? []).map((a) => a.label)).toEqual(['Reveal in Finder'])

    expect(remoteMd.primary.label).toBe('Open file')
    expect(remoteMd.alternate?.label).toBe('Download & open with default app')
    expect((remoteMd.secondaryActions ?? []).map((a) => a.label)).toEqual(['Download…'])
  })

  it('refuses local symlink escapes and directories on every popover action and modifier click', async () => {
    for (const badStat of [
      { isDirectory: false, escapesWorktree: true },
      { isDirectory: true, escapesWorktree: false }
    ]) {
      vi.clearAllMocks()
      vi.mocked(statUserOpenedPath).mockResolvedValue(badStat)

      const requests: LinkActionRequest[] = []
      const host = {
        request: (req: LinkActionRequest) => requests.push(req),
        rootRef: { current: null }
      }

      openBotItemPinnedFile('escape.html', LOCAL_CTX, 'system')
      await flush()
      handleBotItemFileLinkClick('escape.html', LOCAL_CTX, makeClickEvent(), host)
      const htmlReq = requests[0]
      await htmlReq.primary.run()
      await htmlReq.alternate?.run()
      for (const action of htmlReq.secondaryActions ?? []) {
        await action.run()
      }

      handleBotItemFileLinkClick('escape.md', LOCAL_CTX, makeClickEvent(), host)
      const mdReq = requests[1]
      await mdReq.primary.run()
      await mdReq.alternate?.run()

      handleBotItemFileLinkClick('escape.html', LOCAL_CTX, makeClickEvent({ metaKey: true }), host)
      handleBotItemFileLinkClick(
        'escape.html',
        LOCAL_CTX,
        makeClickEvent({ metaKey: true, shiftKey: true }),
        host
      )
      await flush()

      expect(openFilePathMock).not.toHaveBeenCalled()
      expect(openLocalBrowserLink).not.toHaveBeenCalled()
      expect(openLinkedFileInEditor).not.toHaveBeenCalled()
      expect(revealInFileManager).not.toHaveBeenCalled()
      expect(callHostRoute).not.toHaveBeenCalled()
      expect(toast.error).toHaveBeenCalled()
    }
  })

  it('keeps a Git Bash spelling of a bot file confined after drive mapping', async () => {
    const ref = '/d/bots/cos/escape.html'
    const worktreePath = 'D:/bots/cos'
    const context: BotItemFileContext = {
      fileLinkContext: { ...LOCAL_CTX.fileLinkContext, worktreePath },
      runtimeContext: { ...LOCAL_CTX.runtimeContext, worktreePath },
      itemLinks: [{ kind: 'file', ref }]
    }
    vi.mocked(statUserOpenedPath).mockResolvedValue({ isDirectory: false, escapesWorktree: true })
    openBotItemPinnedFile(ref, context, 'system')
    await flush()
    expect(statUserOpenedPath).toHaveBeenCalledWith(expect.anything(), 'D:\\bots\\cos\\escape.html')
    expect(openFilePathMock).not.toHaveBeenCalled()
    expect(openLocalBrowserLink).not.toHaveBeenCalled()
  })

  it('refuses remote paired symlink escapes cleanly without cross-workspace resolution or download', async () => {
    vi.mocked(statUserOpenedPath).mockRejectedValue(new Error(PATH_OUTSIDE_ALLOWED_DIRECTORIES))
    const requests: LinkActionRequest[] = []
    const host = {
      request: (req: LinkActionRequest) => requests.push(req),
      rootRef: { current: null }
    }

    openBotItemPinnedFile('escape.html', REMOTE_CTX, 'system')
    await flush()
    handleBotItemFileLinkClick('escape.html', REMOTE_CTX, makeClickEvent(), host)
    const remoteReq = requests[0]
    await remoteReq.primary.run()
    await remoteReq.alternate?.run()
    for (const action of remoteReq.secondaryActions ?? []) {
      await action.run()
    }
    await flush()

    expect(callHostRoute).not.toHaveBeenCalled()
    expect(openLocalBrowserLink).not.toHaveBeenCalled()
    expect(openRuntimeFileWithDefaultApp).not.toHaveBeenCalled()
    expect(downloadRuntimeFileToClient).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("isn't in this bot's folder"))
  })

  it.each([
    ['report.html', '/bots/cos/report.html'],
    ['/reports/demo.html', '/reports/demo.html']
  ])('opens local %s in the requested browser', async (path, absolutePath) => {
    vi.mocked(statUserOpenedPath).mockResolvedValue({ isDirectory: false, escapesWorktree: false })
    const context: BotItemFileContext = { ...LOCAL_CTX, itemLinks: [{ kind: 'file', ref: path }] }
    const opened = openBotItemPinnedFile(path, context, 'orca')
    await flush()

    expect(opened).toBe(true)
    expect(openFilePathMock).not.toHaveBeenCalled()
    expect(openLocalBrowserLink).toHaveBeenCalledWith(
      expect.objectContaining({ url: `file://${absolutePath}` })
    )
    openBotItemPinnedFile(path, context, 'system')
    await flush()
    expect(openFilePathMock).toHaveBeenCalledExactlyOnceWith(absolutePath, 'local', undefined)
    expect(callHostRoute).not.toHaveBeenCalled()
  })

  it('uses only the confined local path for a system open and downloads from the owning host for remote files', async () => {
    vi.mocked(statUserOpenedPath).mockResolvedValue({ isDirectory: false, escapesWorktree: false })
    expect(openBotItemPinnedFile('../escape.html', LOCAL_CTX, 'system')).toBe(false)
    openBotItemPinnedFile('report.html', LOCAL_CTX, 'system')
    await flush()
    openBotItemPinnedFile('report.html', REMOTE_CTX, 'system')
    await flush()

    expect(openFilePathMock).toHaveBeenCalledExactlyOnceWith(
      '/bots/cos/report.html',
      'local',
      undefined
    )
    expect(openRuntimeFileWithDefaultApp).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreeId: 'folder:fw-remote',
        filePath: '/srv/bots/cos/report.html'
      }),
      expect.anything()
    )
    expect(openLocalBrowserLink).not.toHaveBeenCalled()
  })

  it.each([
    ['Z:\\Reports\\demo.html', 'Z:/Reports/demo.html', 'D:/bots/remote'],
    ['/srv/reports/demo.html', '/srv/reports/demo.html', '/srv/bots/cos']
  ])(
    'previews and downloads pinned %s only through its paired host',
    async (ref, path, worktreePath) => {
      const itemLinks = [{ kind: 'file', ref }] as const
      const context: BotItemFileContext = {
        itemLinks,
        fileLinkContext: { ...REMOTE_CTX.fileLinkContext, worktreePath },
        runtimeContext: { ...REMOTE_CTX.runtimeContext, worktreePath }
      }
      const page = botItemPinnedPage(itemLinks)
      if (page?.kind !== 'file') {
        throw new Error('Expected a pinned file')
      }
      expect(botItemFilePath(page.path, context)).toBe(path)
      expect(callHostRoute).not.toHaveBeenCalled()
      vi.mocked(callHostRoute).mockResolvedValue({
        worktree: 'folder:fw-remote',
        relativePath: null,
        absolutePath: ref,
        exists: true,
        isDirectory: false,
        openTarget: {
          kind: 'absolute-file',
          provider: 'local',
          grantId: 'grant-file',
          absolutePath: ref
        }
      })
      expect(openBotItemPinnedFile(page.path, context, 'orca')).toBe(true)
      await flush()
      expect(callHostRoute).toHaveBeenCalledWith(
        { target: { kind: 'environment', environmentId: 'paired-studio' }, at: 'local' },
        'files.resolveTerminalPath',
        { worktree: 'id:folder:fw-remote', pathText: path, crossWorkspace: true },
        expect.anything()
      )
      expect(openLocalBrowserLink).toHaveBeenCalledWith(
        expect.objectContaining({
          destination: expect.objectContaining({
            executionHostId: 'runtime:paired-studio',
            resource: {
              kind: 'document',
              docLocation: { kind: 'workspace-doc', worktreeId: 'folder:fw-remote', filePath: ref }
            }
          })
        })
      )
      expect(openBotItemPinnedFile(page.path, context, 'system')).toBe(true)
      await flush()
      expect(openRuntimeFileWithDefaultApp).toHaveBeenCalledWith(
        expect.objectContaining({
          target: { kind: 'environment', environmentId: 'paired-studio' },
          worktreeId: 'folder:fw-remote',
          filePath: ref,
          terminalArtifactGrantId: 'grant-file'
        }),
        expect.anything()
      )
      expect(openFilePathMock).not.toHaveBeenCalled()
      expect(statUserOpenedPath).not.toHaveBeenCalled()
      expect(toast.error).not.toHaveBeenCalled()
    }
  )

  it('downloads an explicitly attached document from its holding workspace only', async () => {
    const path = '/srv/reports/notes.md'
    const requests: LinkActionRequest[] = []
    const host = {
      request: (req: LinkActionRequest) => requests.push(req),
      rootRef: { current: null }
    }
    const context: BotItemFileContext = { ...REMOTE_CTX, itemLinks: [{ kind: 'file', ref: path }] }
    handleBotItemFileLinkClick(path, context, makeClickEvent(), host)
    vi.mocked(callHostRoute).mockResolvedValueOnce({
      worktree: 'folder:reports',
      relativePath: 'notes.md',
      absolutePath: path,
      exists: true,
      isDirectory: false
    })
    await requests[0].alternate?.run()
    await flush()
    expect(openRuntimeFileWithDefaultApp).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreeId: 'folder:reports',
        target: { kind: 'environment', environmentId: 'paired-studio' },
        relativePath: 'notes.md'
      }),
      expect.anything()
    )
    expect(openFilePathMock).not.toHaveBeenCalled()
    expect(statUserOpenedPath).not.toHaveBeenCalled()
  })

  it('never retries a missing paired file on this computer or treats a directory as a file', async () => {
    const stat = vi.fn()
    vi.stubGlobal('window', { api: { fs: { stat }, shell: { openFilePath: openFilePathMock } } })
    const path = '/srv/reports/demo.html'
    const itemLinks = [{ kind: 'file', ref: path }] as const
    vi.mocked(statUserOpenedPath).mockResolvedValue({ isDirectory: true, escapesWorktree: false })
    for (const destination of ['orca', 'system'] as const) {
      openBotItemPinnedFile(path, { ...LOCAL_CTX, itemLinks }, destination)
      await flush()
      vi.mocked(callHostRoute).mockResolvedValueOnce({
        worktree: 'folder:fw-remote',
        relativePath: null,
        absolutePath: null,
        exists: false,
        isDirectory: false
      })
      openBotItemPinnedFile(path, { ...REMOTE_CTX, itemLinks }, destination)
      await flush()
      vi.mocked(callHostRoute).mockResolvedValueOnce({
        worktree: 'folder:reports',
        relativePath: 'demo.html',
        absolutePath: path,
        exists: true,
        isDirectory: true
      })
      openBotItemPinnedFile(path, { ...REMOTE_CTX, itemLinks }, destination)
      await flush()
    }
    expect(toast.error).toHaveBeenCalledTimes(6)
    expect(stat).not.toHaveBeenCalled()
    expect(openDetectedFolder).not.toHaveBeenCalled()
    expect(openLocalBrowserLink).not.toHaveBeenCalled()
    expect(openRuntimeFileWithDefaultApp).not.toHaveBeenCalled()
    expect(openFilePathMock).not.toHaveBeenCalled()
  })

  it('resolves reassigned same-host bot-folder absolute paths to the owning bot workspace', async () => {
    vi.mocked(readHostBots).mockReturnValue([
      { ...fixtureCos, id: 'bot-other', folderWorkspaceId: 'fw-other' }
    ])
    useAppStore.setState({
      folderWorkspaces: [
        ...useAppStore.getState().folderWorkspaces,
        makeFolderWorkspace({ id: 'fw-other', name: 'Design Bot', folderPath: '/bots/design' })
      ]
    })
    vi.mocked(statUserOpenedPath).mockResolvedValue({ isDirectory: false, escapesWorktree: false })

    const requests: LinkActionRequest[] = []
    const host = {
      request: (req: LinkActionRequest) => requests.push(req),
      rootRef: { current: null }
    }

    handleBotItemFileLinkClick('/bots/design/mock.html', LOCAL_CTX, makeClickEvent(), host)
    expect(requests).toHaveLength(1)
    expect(requests[0].destination).toBe('/bots/design/mock.html')

    await requests[0].alternate?.run()
    await flush()

    expect(statUserOpenedPath).toHaveBeenCalledWith(
      expect.objectContaining({ worktreeId: 'folder:fw-other', worktreePath: '/bots/design' }),
      '/bots/design/mock.html'
    )
  })
})
