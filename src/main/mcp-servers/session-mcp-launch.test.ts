import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeTestBot } from '../../shared/bots/core/bot.test-fixture'
import { _resetSecretStoreForTests, setSecretStore } from '../../shared/secure-storage/secret-store'
import {
  diffProjectBoundBotMcpScopes,
  listProjectBoundBotHomeKeys,
  resolveBotMcpWorkspaceKey,
  snapshotProjectBoundBotMcpScopes
} from '../bots/workspaces/bot-project-session-context'
import { useBotToolCredentialsRoot } from '../bots/tools/bot-tool-credentials'
import { changeBotToolEntries } from '../bots/tools/bot-tools-file'
import { mcpServerConnection } from './mcp-server-connection'
import { sessionMcpLaunchTools } from './session-mcp-launch'

const dirs: string[] = []
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
const relay = { grant: async () => ({ origin: 'http://127.0.0.1:4100', token: 'the-token' }) }

beforeEach(() => {
  useBotToolCredentialsRoot(tempDir('mcp-credentials-'))
  setSecretStore({
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text, 'utf8'),
    decryptString: (cipher) => cipher.toString('utf8'),
    describeProtectionGap: () => null
  })
})
afterEach(() => {
  useBotToolCredentialsRoot(null)
  _resetSecretStoreForTests()
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const session = (provider: string, workspaceId: string) => ({
  provider,
  location: { workspaceId }
})

describe('the MCP servers a chat launches with', () => {
  it('scopes host servers to each bot’s home folder and ignores spoofed workspace claims', async () => {
    const hostFolder = tempDir('mcp-host-list-')
    const onlyBotA = { name: 'only-a', command: 'npx', args: ['only-a-mcp'] }
    const onlyBotB = { name: 'only-b', command: 'npx', args: ['only-b-mcp'] }
    const notBotA = { name: 'not-a', command: 'npx', args: ['not-a-mcp'] }
    await changeBotToolEntries(hostFolder, () => [
      {
        server: onlyBotA,
        extras: { id: 'id-only-a', workspaces: { later: false, on: ['folder:a'], off: [] } }
      },
      {
        server: onlyBotB,
        extras: { id: 'id-only-b', workspaces: { later: false, on: ['folder:b'], off: [] } }
      },
      {
        server: notBotA,
        extras: { id: 'id-not-a', workspaces: { later: true, on: [], off: ['folder:a'] } }
      }
    ])

    const launchA = await sessionMcpLaunchTools(
      { id: 'bot-a', hostMcpServers: true },
      session('claude', 'folder:a'),
      tempDir('bot-a-home-'),
      { relay, hostFolder }
    )
    expect(launchA.tools.servers.map((server) => server.name)).toEqual(['only-a'])

    const launchB = await sessionMcpLaunchTools(
      { id: 'bot-b', hostMcpServers: true },
      session('claude', 'folder:b'),
      tempDir('bot-b-home-'),
      { relay, hostFolder }
    )
    expect(launchB.tools.servers.map((server) => server.name)).toEqual(['only-b', 'not-a'])

    const botA = makeTestBot({
      id: 'bot-a',
      name: 'Alpha',
      folder: 'alpha',
      folderWorkspaceId: 'a',
      hostMcpServers: true
    })
    const botB = makeTestBot({
      id: 'bot-b',
      name: 'Beta',
      folder: 'beta',
      folderWorkspaceId: 'b',
      hostMcpServers: true
    })
    const runtime = {
      parts: {
        bots: {
          lookAround: { botOfLook: () => null, botOfTidyUp: () => null },
          records: { enabled: () => true, list: () => [botA, botB] }
        },
        catalog: { listRepos: () => [] }
      }
    }
    const tokenRelay = {
      ...relay,
      botOf: (token: string) => (token === 'token-a' ? 'bot-a' : null)
    }

    // Security invariant: a caller with bot A's token claiming bot B's workspace still gets bot A's scope.
    expect(
      await mcpServerConnection(
        runtime,
        { id: 'id-only-b', agent: 'claude', workspaceId: 'folder:b', botToken: 'token-a' },
        { relay: tokenRelay, folder: hostFolder }
      )
    ).toEqual({ on: false })
    expect(
      await mcpServerConnection(
        runtime,
        { id: 'id-not-a', agent: 'claude', workspaceId: 'folder:b', botToken: 'token-a' },
        { relay: tokenRelay, folder: hostFolder }
      )
    ).toEqual({ on: false })
    expect(
      await mcpServerConnection(
        runtime,
        { id: 'id-only-a', agent: 'claude', workspaceId: 'folder:b', botToken: 'token-a' },
        { relay: tokenRelay, folder: hostFolder }
      )
    ).toEqual({ on: true, command: 'npx', args: ['only-a-mcp'], env: {} })
  })

  it('scopes project-bound bot orchestration chats uniformly to their own home folder while keeping repo MCPs for worktrees', async () => {
    const hostFolder = tempDir('mcp-host-list-')
    await changeBotToolEntries(hostFolder, () => [
      {
        server: { name: 'repo-only', command: 'npx', args: ['repo-only-mcp'] },
        extras: { id: 'id-repo-only', workspaces: { later: false, on: ['repo-1'], off: [] } }
      },
      {
        server: { name: 'bot-folder-tool', command: 'npx', args: ['bot-folder-mcp'] },
        extras: { id: 'id-bot-folder', workspaces: { later: false, on: ['folder:p'], off: [] } }
      }
    ])

    const projectBot = makeTestBot({
      id: 'bot-proj',
      name: 'ProjectBot',
      folder: 'proj',
      folderWorkspaceId: 'p',
      projectId: 'proj-1',
      hostMcpServers: true
    })
    const sshProjectBot = makeTestBot({
      id: 'bot-ssh-proj',
      name: 'SshProjectBot',
      folder: 'ssh-proj',
      folderWorkspaceId: 'r',
      projectId: 'proj-ssh',
      hostMcpServers: true
    })
    const standaloneBot = makeTestBot({
      id: 'bot-solo',
      name: 'SoloBot',
      folder: 'solo',
      folderWorkspaceId: 's',
      hostMcpServers: true
    })
    const repos = [
      {
        id: 'repo-1',
        displayName: 'Orca',
        path: '/work/orca',
        badgeColor: '#000000',
        addedAt: 0
      },
      {
        id: 'ssh-repo',
        displayName: 'Remote',
        path: '/remote/orca',
        badgeColor: '#000000',
        addedAt: 0,
        connectionId: 'ssh-host'
      }
    ]
    const runtime = {
      parts: {
        catalog: { listRepos: () => repos },
        bots: {
          records: { enabled: () => true, list: () => [projectBot, sshProjectBot, standaloneBot] },
          lookAround: { botOfLook: () => null, botOfTidyUp: () => null }
        }
      },
      listRepos: () => repos,
      listProjects: () => [
        {
          id: 'proj-1',
          displayName: 'Orca Project',
          badgeColor: '#000000',
          sourceRepoIds: ['repo-1'],
          createdAt: 0,
          updatedAt: 0
        },
        {
          id: 'proj-ssh',
          displayName: 'SSH Project',
          badgeColor: '#000000',
          sourceRepoIds: ['ssh-repo'],
          createdAt: 0,
          updatedAt: 0
        }
      ],
      listVisibleProjectHostSetups: () => []
    }
    const tokenRelay = {
      ...relay,
      botOf: (token: string) => (token === 'token-proj' ? 'bot-proj' : null)
    }

    expect(resolveBotMcpWorkspaceKey(projectBot, runtime)).toBe('folder:p')
    expect(resolveBotMcpWorkspaceKey(standaloneBot, runtime)).toBe('folder:s')
    expect(resolveBotMcpWorkspaceKey(sshProjectBot, runtime)).toBe('folder:r')
    // Bot homes stay visible in the MCP workspace checklist so owners can toggle tools per bot folder.
    expect(listProjectBoundBotHomeKeys(runtime)).toEqual([])

    // Project-bound bot orchestration chat skips repo-1-only dev MCPs, mounts folder:p MCPs, while a repo-1 worktree worker mounts repo-1 MCPs.
    expect(
      await mcpServerConnection(
        runtime,
        { id: 'id-repo-only', agent: 'claude', workspaceId: 'folder:s', botToken: 'token-proj' },
        { relay: tokenRelay, folder: hostFolder }
      )
    ).toEqual({ on: false })
    expect(
      await mcpServerConnection(
        runtime,
        { id: 'id-bot-folder', agent: 'claude', workspaceId: 'folder:s', botToken: 'token-proj' },
        { relay: tokenRelay, folder: hostFolder }
      )
    ).toEqual({ on: true, command: 'npx', args: ['bot-folder-mcp'], env: {} })
    expect(
      await mcpServerConnection(
        runtime,
        { id: 'id-repo-only', agent: 'claude', workspaceId: 'repo-1::/work/orca' },
        { relay: tokenRelay, folder: hostFolder }
      )
    ).toEqual({ on: true, command: 'npx', args: ['repo-only-mcp'], env: {} })
  })

  it('keeps project-bound bot MCP scope snapshots stable on folder:<home> across repo catalog changes', () => {
    const projectBot = makeTestBot({ id: 'bot-proj', folderWorkspaceId: 'p', projectId: 'proj-1' })
    const repoA = {
      id: 'repo-a',
      displayName: 'A',
      path: '/work/a',
      badgeColor: '#000000',
      addedAt: 0
    }
    const repoB = {
      id: 'repo-b',
      displayName: 'B',
      path: '/work/b',
      badgeColor: '#000000',
      addedAt: 0
    }
    const storeOf = (repoIds: string[]) => {
      const repos = [repoA, repoB].filter((repo) => repoIds.includes(repo.id))
      return {
        getRepo: (id: string) => repos.find((repo) => repo.id === id),
        getProjects: () => [
          {
            id: 'proj-1',
            displayName: 'Project',
            badgeColor: '#000000',
            sourceRepoIds: repoIds,
            createdAt: 0,
            updatedAt: 0
          }
        ],
        getProjectHostSetups: () => []
      }
    }

    const noLocal = snapshotProjectBoundBotMcpScopes([projectBot], storeOf([]))
    expect(noLocal.workspaceKeys.get('bot-proj')).toBe('folder:p')
    expect([...noLocal.homeKeys]).toEqual([])
    expect(diffProjectBoundBotMcpScopes(null, noLocal)).toEqual({
      changedBotIds: ['bot-proj'],
      homeKeysChanged: true
    })

    const withA = snapshotProjectBoundBotMcpScopes([projectBot], storeOf(['repo-a']))
    const withB = snapshotProjectBoundBotMcpScopes([projectBot], storeOf(['repo-b', 'repo-a']))
    expect(diffProjectBoundBotMcpScopes(noLocal, withA)).toEqual({
      changedBotIds: [],
      homeKeysChanged: false
    })
    expect(diffProjectBoundBotMcpScopes(withA, withB)).toEqual({
      changedBotIds: [],
      homeKeysChanged: false
    })
  })
})
