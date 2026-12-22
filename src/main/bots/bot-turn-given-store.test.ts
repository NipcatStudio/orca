import { BOT_WORK_CHOICE_DEFAULTS } from '#shared/bots/settings/bot-work-choices'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentJournalMessageItem } from '#shared/agent-session/journal/agent-session-journal-types'
import { makeTestBot } from '#shared/bots/core/bot.test-fixture'
import type { BotLane } from '#shared/bots/bot-lanes'
import { _resetSecretStoreForTests, setSecretStore } from '#shared/secure-storage/secret-store'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'
import { writeAcpInstructionsFile } from '../acp/launch/acp-instructions'
import { agentSessionRecordFixture } from '../native-chat/testing/agent-session-record-test-fixture'
import { localBotHomeFilesystem } from './workspaces/bot-home'
import { readBotRecentChats } from './chats/bot-recent-chats'
import { botSessionInstructions } from './chats/bot-session-instructions'
import { createBotSessionMcpWiring } from './bot-session-mcp-filter'
import { useBotToolCredentialsRoot } from './tools/bot-tool-credentials'
import { changeBotToolEntries, writeBotToolServers } from './tools/bot-tools-file'
import { createBotTurnContext } from './turns/bot-turn-context'
import {
  botTurnGivenStoreFile,
  createBotTurnGivenFileIo,
  createBotTurnGivenStore
} from './bot-turn-given-store'
import { botMemoryUpdateText } from './soul-memory/bot-turn-memory-update'
import { botTurnListsUpdate, freshBotLists } from './turns/bot-turn-lists'
import { TAKEN } from './turns/bot-turn-rules.test-fixture'
import { withOpenedAgentSessionInstructionsKey } from '../runtime/agent-session/records/agent-session-instructions-receipt'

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
      undefined,
      givenStore
    )

    // Fresh launch: system preamble omits MEMORY.md completely.
    const freshInstructions = await botSessionInstructions(
      ctx,
      [{ ...bot, choices: BOT_WORK_CHOICE_DEFAULTS }],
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
      undefined,
      store1
    )
    await botSessionInstructions(
      ctx1,
      [{ ...bot, choices: BOT_WORK_CHOICE_DEFAULTS }],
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
      undefined,
      store2
    )
    await botSessionInstructions(
      ctx2,
      [{ ...bot, choices: BOT_WORK_CHOICE_DEFAULTS }],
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
    const recent1 = { text: '[Recent] lane-a', key: 'r1' }
    const work1 = { text: '[Work] item 1', key: 'w1' }
    const work2 = { text: '[Work] item 2', key: 'w2' }
    const first = botTurnListsUpdate(freshBotLists(), { chats: recent1, work: work1 })
    expect(first?.text).toBe('[Recent] lane-a\n\n[Work] item 1')
    const changed = botTurnListsUpdate(first!.next, { chats: recent1, work: work2 })
    expect(changed?.text).toBe('[Work] item 2')
    expect(botTurnListsUpdate(changed!.next, { chats: recent1, work: work2 })).toBeNull()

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
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal store seam for Topic Lane membership suppression check.
    const topicRuntime = {
      parts: {
        bots: {
          records: { list: () => [makeTestBot({ id: 'bot-1' })] }
        },
        host: {
          requireStore: () => ({
            getBotLanes: () => ({
              lanes: [topicLane],
              memberships: [{ chatId: 'chat-ops', laneId: 'lane-ops' }]
            })
          })
        }
      }
    } as unknown as Parameters<typeof readBotRecentChats>[0]
    const topicRecent = await readBotRecentChats(topicRuntime, 'bot-1', 'chat-ops', 'antigravity')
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

  it('[P1-7] keeps launch receipt synced to frozen <sessionId>.md on Pi resume, delivers newly connected GitHub rules on next turn, and does not freeze non-Bot files', async () => {
    const dataDir = join(root, 'data-p1-7')
    const botHome = join(root, 'bot-p1-7')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(botHome, { recursive: true })
    writeFileSync(join(botHome, 'SOUL.md'), '# Release Bot\nKeep builds green.\n')

    let currentBot = makeTestBot({
      id: 'bot-pi-gh',
      name: 'Release Bot',
      agent: 'pi',
      folderWorkspaceId: 'home-pi-gh',
      github: null
    })
    const givenStore = createBotTurnGivenStore(
      createBotTurnGivenFileIo(() => botTurnGivenStoreFile(dataDir))
    )
    const ctx = createBotTurnContext(
      localBotHomeFilesystem,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => ({ ...currentBot, choices: BOT_WORK_CHOICE_DEFAULTS }),
      undefined,
      undefined,
      undefined,
      givenStore
    )

    // 1. Initial fresh Pi launch WITHOUT GitHub.
    const sessionId = 'sess-pi-gh-sync'
    let record = agentSessionRecordFixture({
      sessionId,
      provider: 'pi',
      location: { workspaceId: folderWorkspaceKey('home-pi-gh') }
    })
    const freshText = await botSessionInstructions(
      ctx,
      [{ ...currentBot, choices: BOT_WORK_CHOICE_DEFAULTS }],
      {
        sessionId,
        provider: 'pi',
        instructionsKey: record.instructionsKey,
        forkedFrom: undefined,
        location: record.location,
        providerHandleChain: [],
        instructionsEachStart: true
      },
      botHome
    )
    expect(freshText).not.toContain('github-pr')
    const frozenPath = await writeAcpInstructionsFile(dataDir, sessionId, freshText!, {
      reuseExisting: false,
      onReused: () => ctx.instructionsFrozen?.(sessionId)
    })
    record = withOpenedAgentSessionInstructionsKey(record, ctx.launchedInstructions?.(sessionId), {
      origin: 'created'
    })
    const initialKey = record.instructionsKey
    expect(initialKey).toBeTruthy()
    await givenStore.flush()

    // 2. Connect GitHub to the Bot, then resume Pi session with frozen <sessionId>.md (`reuseExisting: true`).
    currentBot = {
      ...currentBot,
      github: { ownerUserId: 'gh-owner-1' }
    }
    const resumedText = await botSessionInstructions(
      ctx,
      [{ ...currentBot, choices: BOT_WORK_CHOICE_DEFAULTS }],
      {
        sessionId,
        provider: 'pi',
        instructionsKey: record.instructionsKey,
        forkedFrom: undefined,
        location: record.location,
        providerHandleChain: [
          {
            linkId: 'l1',
            handle: { transport: 'jsonl-rpc', agent: 'pi', nativeId: '/sessions/pi-1.jsonl' },
            origin: 'created',
            mintedAtFence: 1,
            observedAt: 1_000
          }
        ],
        instructionsEachStart: true
      },
      botHome
    )
    expect(resumedText).toContain('github-pr')
    await writeAcpInstructionsFile(dataDir, sessionId, resumedText!, {
      reuseExisting: true,
      onReused: () => ctx.instructionsFrozen?.(sessionId)
    })
    // Disk file remains frozen WITHOUT github-pr, AND receipt stays pinned to initialKey (NOT overwritten!).
    expect(readFileSync(frozenPath, 'utf8')).not.toContain('github-pr')
    record = withOpenedAgentSessionInstructionsKey(record, ctx.launchedInstructions?.(sessionId), {
      origin: 'resumed'
    })
    expect(record.instructionsKey).toBe(initialKey)

    // 3. Next turn detects initialKey !== newKey and delivers the incremental GitHub connector rules!
    const nextTurn = await ctx.plan(sessionId, USER_MSG, record.instructionsKey)
    expect(nextTurn?.text).toContain('[Orca rules update:')
    expect(nextTurn?.text).toContain('github-pr')
    nextTurn?.given({ ...TAKEN, instructionsRecorded: true })

    // 4. Non-Bot session (`freezeInstructions === false` -> `reuseExisting: false`) rewrites on resume.
    const nonBotPath = await writeAcpInstructionsFile(dataDir, 'non-bot-pi', 'v1 instructions', {
      reuseExisting: false
    })
    await writeAcpInstructionsFile(dataDir, 'non-bot-pi', 'v2 instructions', {
      reuseExisting: false
    })
    expect(readFileSync(nonBotPath, 'utf8')).toBe('v2 instructions')
  })

  it('[P2-9] preserves MEMORY.md changes across one-sided ## headings, preamble deletion, and full file clear', () => {
    // (a) Only one side has ## headings -> falls back to full bounded text without dropping non-## prose.
    const h2ToPlain = botMemoryUpdateText(
      '## Old Section\n- item one',
      'Plain replacement note without any h2 heading.'
    )
    expect(h2ToPlain).toContain('Plain replacement note without any h2 heading.')

    const plainToH2 = botMemoryUpdateText(
      'Plain intro paragraph before organizing.',
      '## Organized\nParagraph inside section.'
    )
    expect(plainToH2).toContain('## Organized')
    expect(plainToH2).toContain('Paragraph inside section.')

    // (b) Preamble before first ## edited or deleted -> explicitly emits change instead of returning null.
    const preambleDeleted = botMemoryUpdateText(
      '# Archive\nLegacy top-level banner\n\n## Keep\n- steady fact',
      '## Keep\n- steady fact'
    )
    expect(preambleDeleted).not.toBeNull()
    expect(preambleDeleted).toContain('# Archive')

    // (c) File cleared to empty string -> explicitly notifies cleared/empty instead of null or partial heading removal.
    const cleared = botMemoryUpdateText('## Keep\n- steady fact\n\n## More\n- other', '')
    expect(cleared).not.toBeNull()
    expect(cleared).toContain('(empty)')
  })

  it('persists atomically via async fs.promises, serializes concurrent pre-load and multi-session writes, and falls back on missing or corrupt JSON', async () => {
    const nestedDir = join(root, 'async-store', 'nested')
    const storePath = botTurnGivenStoreFile(nestedDir)

    // 1. Missing parent dir & missing file: pre-load set/delete mutations queue safely and persist atomically without leftover .tmp files.
    const writer = createBotTurnGivenStore(createBotTurnGivenFileIo(() => storePath))
    writer.set('sess-drop', { soulHash: 's0', memoryHash: 'm0', rulesHash: 'r0', updatedAt: 10 })
    writer.set('sess-keep', { soulHash: 's1', memoryHash: 'm1', rulesHash: 'r1', updatedAt: 20 })
    writer.delete('sess-drop')
    expect(writer.get('sess-keep')?.soulHash).toBe('s1')
    expect(writer.get('sess-drop')).toBeUndefined()
    for (let i = 0; i < 12; i++) {
      writer.set(`sess-burst-${i}`, {
        soulHash: `s-${i}`,
        memoryHash: `m-${i}`,
        rulesHash: `r-${i}`,
        memoryText: `note-${i}`,
        updatedAt: 100 + i
      })
    }
    await writer.flush()
    expect(readdirSync(nestedDir)).toEqual(['bot-turn-given.json'])

    // 2. Concurrent pre-load mutations on top of an existing disk file merge without losing prior or new entries.
    const merger = createBotTurnGivenStore(createBotTurnGivenFileIo(() => storePath))
    merger.set('sess-overlay', {
      soulHash: 'so',
      memoryHash: 'mo',
      rulesHash: 'ro',
      updatedAt: 500
    })
    merger.delete('sess-burst-0')
    await merger.flush()

    const reader = createBotTurnGivenStore(createBotTurnGivenFileIo(() => storePath))
    await reader.load()
    expect(reader.get('sess-keep')?.soulHash).toBe('s1')
    expect(reader.get('sess-overlay')?.soulHash).toBe('so')
    expect(reader.get('sess-burst-0')).toBeUndefined()
    expect(reader.get('sess-burst-11')?.memoryText).toBe('note-11')

    // 3. Corrupt JSON and invalid schema recover cleanly to empty state and allow subsequent writes.
    writeFileSync(storePath, '{corrupt json', 'utf8')
    const corrupted = createBotTurnGivenStore(createBotTurnGivenFileIo(() => storePath))
    await corrupted.load()
    expect(corrupted.get('sess-keep')).toBeUndefined()
    corrupted.set('sess-recovered', {
      soulHash: 'sr',
      memoryHash: 'mr',
      rulesHash: 'rr',
      updatedAt: 900
    })
    await corrupted.flush()

    const afterRecovery = createBotTurnGivenStore(createBotTurnGivenFileIo(() => storePath))
    await afterRecovery.load()
    expect(afterRecovery.get('sess-recovered')?.soulHash).toBe('sr')
  })
})
