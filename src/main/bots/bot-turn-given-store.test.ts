import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import { makeTestBot } from '../../shared/bots/bot.test-fixture'
import type { BotLane } from '../../shared/bots/bot-lanes'
import { _resetSecretStoreForTests, setSecretStore } from '../../shared/secure-storage/secret-store'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import { writeAcpInstructionsFile } from '../acp/launch/acp-instructions'
import { agentSessionRecordFixture } from '../native-chat/testing/agent-session-record-test-fixture'
import { localBotHomeFilesystem } from './bot-home'
import { readBotRecentChats } from './bot-recent-chats'
import { botSessionInstructions } from './bot-session-instructions'
import { createBotSessionMcpWiring } from './bot-session-mcp-filter'
import { useBotToolCredentialsRoot } from './bot-tool-credentials'
import { changeBotToolEntries, writeBotToolServers } from './bot-tools-file'
import { createBotTurnContext } from './bot-turn-context'
import {
  botTurnGivenStoreFile,
  createBotTurnGivenFileIo,
  createBotTurnGivenStore
} from './bot-turn-given-store'
import { botMemoryUpdateText } from './bot-turn-memory-update'
import { joinedTurnSections, type TurnSectionsMemo } from './bot-turn-notes'
import { TAKEN } from './bot-turn-rules.test-fixture'

const USER_MSG: AgentJournalMessageItem = {
  kind: 'message',
  role: 'user',
  blocks: [{ type: 'text', text: 'Check queue status.' }]
}

describe('Wave 2 prefix freeze, persisted turn hashes, ## section diff, and MCP filtering', () => {
  let root = ''

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orca-bot-given-w2-'))
    useBotToolCredentialsRoot(join(root, 'creds'))
    setSecretStore({
      isEncryptionAvailable: () => true,
      encryptString: (t) => Buffer.from(t, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
      describeProtectionGap: () => null
    })
  })

  afterEach(() => {
    useBotToolCredentialsRoot(null)
    _resetSecretStoreForTests()
    rmSync(root, { recursive: true, force: true })
  })

  it('freezes acp-instructions/<sessionId>.md across resume launches and attaches initial MEMORY.md only on Turn 1 User side', async () => {
    const dataDir = join(root, 'data')
    const botHome = join(root, 'bot-home')
    mkdirSync(botHome, { recursive: true })
    writeFileSync(join(botHome, 'SOUL.md'), '# Coordinator\nKeep answers concise.\n')
    writeFileSync(
      join(botHome, 'MEMORY.md'),
      '## Preferences\n- Use single quotes in shell flags.\n'
    )

    const bot = makeTestBot({ id: 'bot-1', name: 'Coordinator', folderWorkspaceId: 'home-1' })
    const storeFile = botTurnGivenStoreFile(dataDir)
    const givenStore = createBotTurnGivenStore(createBotTurnGivenFileIo(() => storeFile))
    const ctx = createBotTurnContext(
      localBotHomeFilesystem,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      givenStore
    )

    // Fresh launch: system preamble omits MEMORY.md completely.
    const freshInstructions = await botSessionInstructions(
      ctx,
      [bot],
      {
        sessionId: 'sess-freeze-1',
        provider: 'pi',
        instructionsKey: undefined,
        forkedFrom: undefined,
        location: { workspaceId: folderWorkspaceKey('home-1') },
        providerHandleChain: [],
        instructionsEachStart: true
      },
      botHome
    )
    expect(freshInstructions).not.toBeNull()
    expect(freshInstructions).not.toContain('## MEMORY.md')
    expect(freshInstructions).not.toContain('Use single quotes in shell flags')

    const instrPath = await writeAcpInstructionsFile(dataDir, 'sess-freeze-1', freshInstructions!, {
      reuseExisting: false
    })
    const frozenSnapshot = readFileSync(instrPath, 'utf8')

    // Turn 1 delivers the initial MEMORY.md snapshot on the User turn side.
    const turn1 = await ctx.plan('sess-freeze-1', USER_MSG, null)
    expect(turn1?.text).toContain('[Orca: Initial MEMORY.md snapshot')
    expect(turn1?.text).toContain('Use single quotes in shell flags.')
    turn1?.given({ ...TAKEN, instructionsRecorded: true })
    await givenStore.flush()

    // Even if instructions text changes later, resume with reuseExisting=true keeps <sessionId>.md 100% byte-identical.
    const mutatedPath = await writeAcpInstructionsFile(
      dataDir,
      'sess-freeze-1',
      `${freshInstructions}\n\nMUTATED`,
      { reuseExisting: true }
    )
    expect(mutatedPath).toBe(instrPath)
    expect(readFileSync(instrPath, 'utf8')).toBe(frozenSnapshot)
  })

  it('persists { soulHash, memoryHash, rulesHash } across simulated process restarts so unchanged files resend 0 bytes', async () => {
    const dataDir = join(root, 'data-restart')
    const botHome = join(root, 'bot-restart')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(botHome, { recursive: true })
    const soul = '# Coordinator\nDelegate coding tasks.\n'
    const memory = [
      '## Owner Preferences',
      '- Prefer concise status summaries.',
      '',
      '## Architecture Rules',
      '- Keep system prefixes frozen.'
    ].join('\n')
    writeFileSync(join(botHome, 'SOUL.md'), soul)
    writeFileSync(join(botHome, 'MEMORY.md'), memory)

    const bot = makeTestBot({ id: 'bot-r', name: 'Coordinator', folderWorkspaceId: 'home-r' })
    const filePath = botTurnGivenStoreFile(dataDir)

    // Process 1: launch fresh session and complete Turn 1.
    const store1 = createBotTurnGivenStore(createBotTurnGivenFileIo(() => filePath))
    const ctx1 = createBotTurnContext(
      localBotHomeFilesystem,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      store1
    )
    await botSessionInstructions(
      ctx1,
      [bot],
      {
        sessionId: 'sess-restart-1',
        provider: 'antigravity',
        instructionsKey: undefined,
        forkedFrom: undefined,
        location: { workspaceId: folderWorkspaceKey('home-r') },
        providerHandleChain: [],
        instructionsEachStart: false
      },
      botHome
    )
    const initialPlan = await ctx1.plan('sess-restart-1', USER_MSG, null)
    const recordedKey = initialPlan?.instructionsKey ?? null
    initialPlan?.given({ ...TAKEN, instructionsRecorded: true })
    await store1.flush()

    const persisted = store1.get('sess-restart-1')
    expect(persisted).toMatchObject({
      soulHash: expect.any(String),
      memoryHash: expect.any(String),
      rulesHash: recordedKey
    })

    // Process 2 (simulated Orca restart): brand-new store & BotTurnContext reading from disk, files unchanged.
    const store2 = createBotTurnGivenStore(createBotTurnGivenFileIo(() => filePath))
    const ctx2 = createBotTurnContext(
      localBotHomeFilesystem,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      store2
    )
    await botSessionInstructions(
      ctx2,
      [bot],
      {
        sessionId: 'sess-restart-1',
        provider: 'antigravity',
        instructionsKey: recordedKey ?? undefined,
        forkedFrom: undefined,
        location: { workspaceId: folderWorkspaceKey('home-r') },
        providerHandleChain: [{ nativeId: 'agy-conv-1' }],
        instructionsEachStart: false
      },
      botHome
    )
    const afterRestartUnchanged = await ctx2.plan('sess-restart-1', USER_MSG, recordedKey)
    expect(afterRestartUnchanged).toBeNull()

    // Modify ONLY ONE `##` section across another restart -> emits only that section's diff, omitting unchanged sections.
    writeFileSync(
      join(botHome, 'MEMORY.md'),
      [
        '## Owner Preferences',
        '- Prefer concise status summaries.',
        '',
        '## Architecture Rules',
        '- Keep system prefixes frozen.',
        '- Coalesce non-urgent mail in a 2.5s window.'
      ].join('\n')
    )
    const afterSectionEdit = await ctx2.plan('sess-restart-1', USER_MSG, recordedKey)
    expect(afterSectionEdit?.text).toContain('Coalesce non-urgent mail in a 2.5s window.')
    expect(afterSectionEdit?.text).not.toContain('Prefer concise status summaries.')
  })

  it('diffs multi-section MEMORY.md by ## heading when non-fact prose or headings change', () => {
    const before = [
      '## Preferences',
      ...Array.from({ length: 20 }, (_, i) => `- Kept preference line ${i + 1} with extra detail.`),
      '',
      '## Release Checklist',
      '| Gate | Command |',
      '| --- | --- |',
      '| Lint | pnpm lint |',
      '',
      '## Deprecated Notes',
      'Old paragraph.'
    ].join('\n')
    const after = [
      '## Preferences',
      ...Array.from({ length: 20 }, (_, i) => `- Kept preference line ${i + 1} with extra detail.`),
      '',
      '## Release Checklist',
      '| Gate | Command |',
      '| --- | --- |',
      '| Lint | pnpm check:changed |'
    ].join('\n')

    const diff = botMemoryUpdateText(before, after)
    expect(diff).not.toBeNull()
    expect(diff).toContain('## Release Checklist')
    expect(diff).toContain('pnpm check:changed')
    expect(diff).toContain('## Deprecated Notes')
    expect(diff).not.toContain('Kept preference line 1')
  })

  it('suppresses 48h recentChats on Topic Lanes, decouples activeWork from recentChats, and isolates bound-repo dev MCPs from bot orchestration chats', async () => {
    // 1. Decoupled joinedTurnSections: changing activeWork does NOT resend unchanged recentChats.
    const memo: TurnSectionsMemo = new Map()
    const recent1 = { text: '[Recent] lane-a', key: 'r1' }
    const work1 = { text: '[Work] item 1', key: 'w1' }
    const work2 = { text: '[Work] item 2', key: 'w2' }
    expect(joinedTurnSections(memo, 's1', [recent1, work1])?.text).toBe(
      '[Recent] lane-a\n\n[Work] item 1'
    )
    expect(joinedTurnSections(memo, 's1', [recent1, work2])?.text).toBe('[Work] item 2')
    expect(joinedTurnSections(memo, 's1', [recent1, work2])).toBeNull()

    // 2. Topic Lane gets null from readBotRecentChats without reading sibling chats.
    const topicLane: BotLane = {
      id: 'lane-ops',
      botId: 'bot-1',
      homeOf: 'owner',
      slug: 'ops',
      name: 'Ops',
      purpose: 'Operations lane',
      charter: '',
      charterRevision: 1,
      defaults: {},
      currentChatId: 'chat-ops',
      state: 'active',
      sortOrder: 1,
      version: 1,
      createdAt: 1,
      updatedAt: 1
    }
    const topicRecent = await readBotRecentChats(
      {
        bots: { list: () => [makeTestBot({ id: 'bot-1' })] },
        requireStore: () => ({
          getBotLanes: () => ({
            lanes: [topicLane],
            memberships: [{ chatId: 'chat-ops', laneId: 'lane-ops' }]
          })
        })
      } as unknown as Parameters<typeof readBotRecentChats>[0],
      'bot-1',
      'chat-ops',
      'antigravity'
    )
    expect(topicRecent).toBeNull()

    // 3. MCP filter: project-bound bot orchestration chat skips repo-1 dev MCPs while worktree worker mounts them.
    const hostFolder = join(root, 'host-mcp')
    const botHome = join(root, 'proj-bot-home')
    mkdirSync(hostFolder, { recursive: true })
    mkdirSync(botHome, { recursive: true })
    await changeBotToolEntries(hostFolder, () => [
      {
        server: { name: 'heavy-repo-ide', command: 'npx', args: ['heavy-ide-mcp'] },
        extras: { id: 'id-heavy-repo', workspaces: { later: false, on: ['repo-1'], off: [] } }
      },
      {
        server: { name: 'bot-home-helper', command: 'npx', args: ['home-helper-mcp'] },
        extras: {
          id: 'id-home-helper',
          workspaces: { later: false, on: ['folder:proj-bot-fw'], off: [] }
        }
      }
    ])
    await writeBotToolServers(botHome, [
      { name: 'own-comm-tool', command: 'npx', args: ['comm-mcp'] }
    ])

    const projBot = makeTestBot({
      id: 'bot-proj',
      folderWorkspaceId: 'proj-bot-fw',
      projectId: 'proj-1',
      hostMcpServers: true
    })
    const wiring = createBotSessionMcpWiring({
      botOfRecord: (rec) =>
        rec.location.workspaceId === folderWorkspaceKey('proj-bot-fw') ? projBot : null,
      botById: (id) => (id === projBot.id ? projBot : undefined),
      hostFolder
    })
    const botChatRec = agentSessionRecordFixture({
      sessionId: 'bot-lane-session',
      provider: 'codex',
      location: {
        workspaceId: folderWorkspaceKey('proj-bot-fw'),
        executionHostId: 'local',
        wslDistro: null
      }
    })
    const workerRec = agentSessionRecordFixture({
      sessionId: 'worker-wt-session',
      provider: 'codex',
      location: {
        workspaceId: 'repo-1::/work/wt-1',
        executionHostId: 'local',
        wslDistro: null
      }
    })
    const botTools = await wiring.resolveSessionToolServers(botChatRec, botHome, false)
    const workerTools = await wiring.resolveSessionToolServers(workerRec, '/work/wt-1', false)

    expect(botTools.servers.map((s) => s.name)).toEqual(['own-comm-tool', 'bot-home-helper'])
    expect(botTools.servers.map((s) => s.name)).not.toContain('heavy-repo-ide')
    expect(workerTools.servers.map((s) => s.name)).toContain('heavy-repo-ide')
  })
})
