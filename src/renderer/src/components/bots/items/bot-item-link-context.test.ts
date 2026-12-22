import { expect, it } from 'vitest'
import type { AppState } from '@/store/types'
import { useAppStore } from '@/store'
import { makeFolderWorkspace } from '@/store/folder-workspaces/folder-workspace.test-fixture'
import { publicRuntimeEnvironment } from '@/runtime/rpc/testing/paired-runtime-environment-test-fixture'
import { getDefaultSettings } from '../../../../../shared/orca-profiles/constants'
import { resolvePinnedPageRoute, resolveBotItemWebLinkSource } from './bot-item-link-context'

const viewed = (overrides: Partial<AppState>): AppState =>
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the resolver reads only the view, the active workspace and its host, and its tab groups.
  ({
    activeView: 'terminal',
    activeWorktreeId: 'wt-viewed',
    activeWorkspaceExecutionHostId: 'local',
    groupsByWorktree: { 'wt-viewed': [{ id: 'group-viewed', activeTabId: 'tab-viewed' }] },
    activeGroupIdByWorktree: { 'wt-viewed': 'group-viewed' },
    unifiedTabsByWorktree: { 'wt-viewed': [{ id: 'tab-viewed', groupId: 'group-viewed' }] },
    ...overrides
  }) as AppState

const localHost = 'local'

it('opens beside the focused tab of the workspace on screen when it runs on the bot host', () => {
  expect(resolveBotItemWebLinkSource(viewed({}), localHost)).toEqual({
    worktreeId: 'wt-viewed',
    sourceTabId: 'tab-viewed'
  })
})

it('keeps the bot context off the workspace view, where the active workspace is hidden', () => {
  expect(resolveBotItemWebLinkSource(viewed({ activeView: 'tasks' }), localHost)).toBeNull()
})

it("keeps the bot's host browser when the viewed workspace runs elsewhere", () => {
  expect(resolveBotItemWebLinkSource(viewed({}), 'runtime:env-1')).toBeNull()
  expect(
    resolveBotItemWebLinkSource(viewed({ activeWorkspaceExecutionHostId: 'ssh:box' }), localHost)
  ).toBeNull()
})

it('does not borrow an active local workspace for a remote page', () => {
  const bot = { hostId: 'runtime:env-1' as const, folderWorkspaceId: 'fw-remote' }
  const state = { ...useAppStore.getState(), ...viewed({}), folderWorkspaces: [] }
  expect(resolvePinnedPageRoute(state, bot, 'http://localhost:5173/board', 'system')).toBeNull()
})

it('requires an eligible host for both remote loopback destinations even with in-app links', () => {
  const bot = { hostId: 'runtime:env-1' as const, folderWorkspaceId: 'fw-remote' }
  const settings = {
    ...getDefaultSettings('/tmp/mock-home'),
    openLinksInApp: true,
    browserSshWorkspaceRoutingEnabled: true
  }
  const state = {
    ...useAppStore.getState(),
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
    folderWorkspaces: [makeFolderWorkspace({ id: 'fw-remote', executionHostId: bot.hostId })]
  }

  for (const destination of ['orca', 'system'] as const) {
    expect(resolvePinnedPageRoute(state, bot, 'https://example.com/board', destination)).toEqual({
      worktreeId: 'folder:fw-remote',
      sourceOwner: { kind: 'runtime', runtimeEnvironmentId: 'env-1' },
      forceDestination: destination
    })
    for (const url of [
      'http://localhost:5173/board',
      'http://127.0.0.1:5173/board',
      'http://[::1]:5173/board'
    ]) {
      expect(resolvePinnedPageRoute(state, bot, url, destination)).toBeNull()
    }
    expect(
      resolvePinnedPageRoute(
        { ...state, settings },
        bot,
        'http://localhost:5173/board',
        destination
      )?.sourceOwner
    ).toEqual({ kind: 'runtime', runtimeEnvironmentId: 'env-1' })
  }
})
