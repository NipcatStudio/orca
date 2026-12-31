import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import ts from 'typescript-api'
import { expect, it, onTestFinished } from 'vitest'
import { checkAnchors } from './nipcat-upstream-preflight.mjs'
import manifest from './nipcat-upstream-preflight-manifest.json' with { type: 'json' }

const cli = join(import.meta.dirname, 'nipcat-upstream-preflight.mjs')
const options = { encoding: 'utf8', windowsHide: true }
const TOTAL_CHECKS = 3 + Object.keys(manifest.anchors).length

function run(cwd, ...args) {
  let env = process.env
  if (cwd !== process.cwd()) {
    env = { ...process.env }
    delete env.NIPCAT_UPSTREAM_BASE
  }
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, '--json', ...args], {
    ...options,
    cwd,
    env
  })
  expect(stdout, stderr).not.toBe('')
  return { status, ...JSON.parse(stdout) }
}

it('passes all manifest checks against the real checkout and its stable upstream tag', () => {
  const base = process.env.NIPCAT_UPSTREAM_BASE?.trim()
  const args = base ? ['--base', base] : []
  expect(run(process.cwd(), ...args)).toEqual({
    status: 0,
    baseline: expect.stringMatching(/^[a-f0-9]{40}$/u),
    passed: TOTAL_CHECKS,
    total: TOTAL_CHECKS,
    failures: []
  })
})

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'nipcat-preflight-'))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  for (const path of [
    '.github/workflows',
    ...manifest.protectedTables.paths,
    ...Object.values(manifest.anchors).flatMap((anchor) => anchor.paths)
  ]) {
    cpSync(path, join(cwd, path), { recursive: true })
  }
  const git = (...args) => execFileSync('git', args, { ...options, cwd })
  git('init', '-q')
  git('config', 'core.autocrlf', 'false')
  git('config', 'user.name', 'WAIXv')
  git('config', 'user.email', '93478503+WAIXv@users.noreply.github.com')
  git('add', '--', ...manifest.protectedTables.paths)
  git('commit', '-qm', 'Upstream tables')
  return cwd
}

function fails(cwd, id) {
  const result = run(cwd, '--base', 'HEAD')
  expect(result.status).toBe(1)
  expect(result.failures.map((failure) => failure.id)).toEqual([id])
  expect(result.passed).toBe(TOTAL_CHECKS - 1)
}

it('A rejects missing tags, changed bytes, deleted files and untracked additions', () => {
  const cwd = fixture()
  expect(run(cwd)).toMatchObject({
    status: 1,
    failures: [{ id: 'A', message: expect.stringContaining('--base') }]
  })
  expect(run(cwd, '--base', 'HEAD')).toMatchObject({ status: 0, failures: [] })
  const table = join(cwd, 'mobile/src/i18n/en-runtime-required.json')
  writeFileSync(table, '[]')
  fails(cwd, 'A')
  rmSync(table)
  fails(cwd, 'A')
  cpSync('mobile/src/i18n/en-runtime-required.json', table)
  writeFileSync(join(cwd, 'src/renderer/src/i18n/locales/new.json'), '{}')
  fails(cwd, 'A')
})

it('B rejects extra workflows, a missing entry and a directory impersonating it', () => {
  const cwd = fixture()
  const extra = join(cwd, '.github/workflows/fourth.yml')
  writeFileSync(extra, '')
  fails(cwd, 'B')
  rmSync(extra)
  const sync = join(cwd, '.github/workflows/sync-upstream.yml')
  rmSync(sync)
  fails(cwd, 'B')
  mkdirSync(sync)
  writeFileSync(join(sync, 'nested.yml'), '')
  fails(cwd, 'B')
})

it('A detects committed pollution even if the index and working copy hide it', () => {
  const cwd = fixture()
  const git = (...args) => execFileSync('git', args, { ...options, cwd })
  const path = 'src/renderer/src/i18n/en-runtime-required.json'
  writeFileSync(join(cwd, path), '[]')
  git('commit', '-qam', 'Mutate upstream runtime table')
  cpSync(path, join(cwd, path))
  git('add', '--', path)
  expect(run(cwd, '--base', 'HEAD^')).toMatchObject({
    status: 1,
    passed: TOTAL_CHECKS - 1,
    failures: [{ id: 'A' }]
  })
})

it('C names all retired paths, even untracked shells and an empty connector directory', () => {
  const cwd = fixture()
  const retired = [
    'src/main/bots/bot-turn-given-state.ts',
    'src/main/bots/bot-turn-lifecycle.ts',
    'src/renderer/src/components/bots/bot-chat-tab-open.ts',
    'src/shared/bots/bot-item-field-name.ts',
    'src/renderer/src/components/native-chat/markdown/native-chat-markdown-extensions.ts',
    'config/scripts/release/operations/nipcat-follow-upstream-release.mjs',
    'config/scripts/release/operations/nipcat-follow-upstream-release.test.mjs'
  ]
  for (const path of retired) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), 'export {}')
  }
  const connector = 'connectors/orca-discord-connector'
  mkdirSync(join(cwd, connector), { recursive: true })
  const result = run(cwd, '--base', 'HEAD')
  expect(result).toMatchObject({ status: 1, passed: TOTAL_CHECKS - 1, failures: [{ id: 'C' }] })
  for (const path of [...retired, connector]) {
    expect(result.failures[0].message).toContain(path)
  }
})

const turn = 'bot-turn-context.ts'
const wiring = 'bot-structured-session-wiring.ts'
const forgotten = 'bot-memory-tidy-up-forgotten.ts'
const open = 'bot-session-open.ts'
const markdown = 'NativeChatMarkdown.tsx'
const notes = 'bot-turn-notes.ts'
const snapshot = 'external-conversation-events-snapshot.ts'
const connector = 'connector-act.ts'
const enforce = 'enforceScopedSource(source, ref, args.workspace, verb)'

it.each([
  [
    'D01',
    'bot-lane-reset.ts',
    /, \(run, from, to\) =>\s*runtime\.parts\.commands\.automations\.moveRunChat\(run, from, to\)/u,
    ''
  ],
  ['D01', 'bot-lane-reset.ts', 'carryQueuedMessages(await', 'oldCarry(await'],
  [
    'D02',
    'automation-launch-runner.ts',
    'workspaceId: launch.workspaceId,',
    'chatSessionId: launch.chatSessionId,'
  ],
  [
    'D02',
    'automation-launch-runner.ts',
    'workspaceId: launch.workspaceId,',
    '...{ chatSessionId },'
  ],
  ['D03', turn, 'function createBotTurnContext(', 'function movedContext('],
  ['D03', turn, 'const recordListInvalidation =', 'const movedInvalidation ='],
  ['D03', turn, 'const isCurrent =', 'const movedCurrent ='],
  ['D03', turn, 'uncertain: () =>', 'removed: () =>'],
  ['D03', turn, './nipcat-given-persistence', './bot-turn-given-state'],
  ['D03', turn, 'createGivenPersistence(given,', 'oldPersistence(given,'],
  ['D03', turn, 'const compactions =', '{ const given = new Map() }\n  const compactions ='],
  ['D04', wiring, 'sessionContext = isolatedReplyContext(', 'sessionContext = passthrough('],
  ['D04', wiring, "readOnlySession(id) === 'reply-only'", "readOnlySession(id) === 'look-around'"],
  ['D04', wiring, '...sessionContext,', '...turnContext,'],
  ['D04', wiring, 'replyOnly(id) ? null : context.plan', 'false ? null : context.plan'],
  [
    'D04',
    wiring,
    'replyOnly(id) ? null : (context.launchUpdate',
    'false ? null : (context.launchUpdate'
  ],
  ['D04', wiring, 'if (!replyOnly(id))', 'if (replyOnly(id))'],
  ['D04', wiring, 'sessionContext.turnEnded?.(', 'turnContext.turnEnded?.('],
  [
    'D04',
    wiring,
    'const launchScans =',
    'const sessionProviders = new Map()\n  const launchScans ='
  ],
  ['D05', 'bot-items-owner.ts', 'answers && !via && !actor.person', 'answers'],
  ['D05', 'bot-items-reads.ts', "json_type(reply.data, '$.ownerSourced') = 'true'", '1 = 1'],
  ['D05', 'bot-memory-tidy-up-chats.ts', '!FAKE_CARD.test(text)', 'true'],
  ['D05', 'bot-memory-tidy-up-chats.ts', 'isUntaggedUserMessage(body)', 'true'],
  ['D05', forgotten, 'forgotten.filter(', '[].filter('],
  ['D05', forgotten, 'old.secret || !restated.has(old)', '!restated.has(old)'],
  ['D05', forgotten, 'matches(line).length', 'false'],
  ['D05', forgotten, '!restated.has(old)', 'false'],
  ['D06', open, 'function openBotChatTab(', 'function movedTab('],
  ['D06', open, 'routeBotOpen(', 'oldRoute('],
  ['D06', open, 'function recordWorkerVisit(', 'function movedVisit('],
  ['D06', open, 'opened === true &&', 'opened &&'],
  ['D06', open, 'opened === true &&', 'opened === true ||'],
  ['D06', open, 'opened === true ?', 'opened ?'],
  [
    'D06',
    open,
    'opened === true ? markSeen(agent, [sessionId]) : undefined',
    'opened === true ? undefined : markSeen(agent, [sessionId])'
  ],
  ['D07', markdown, 'function withFileDestinations(', 'function movedDestinations('],
  ['D07', markdown, 'isBoldOnlyParagraph(node)', 'false'],
  ['D07', markdown, 'return appendNipcatReviewLinks(', 'return ('],
  ['D08', 'BotActivityPanel.tsx', 'botKey: botSettingsKey(bot), page: null', 'page: null'],
  ['D09', 'bot-types.ts', 'Object.values(bot.localChannels', 'Object.values(bot.connections'],
  ['D09', 'bot-types.ts', 'config.enabled !== false', 'config.enabled'],
  ['D10', connector, 'if (localChannel)', 'if (source)'],
  [
    'D10',
    connector,
    /if \(localChannel\)([\s\S]+?)enforceScopedSource\(source, ref, args.workspace, verb\)/u,
    `${enforce}\n  if (localChannel)$1`
  ],
  ['D11', notes, '&& !skipSiblingChats', ''],
  ['D11', notes, 'sources.isTopicLane?.(sessionId) === true', 'false'],
  [
    'D11',
    notes,
    /activeWorkSlot\(\s*botId,\s*audience,\s*\{ agent, cliCommand: botSessionCliCommand\(sessionId\) \},\s*sessionId\s*\)/u,
    'skipSiblingChats ? undefined : activeWorkSlot(botId, audience, { agent, cliCommand: botSessionCliCommand(sessionId) }, sessionId)'
  ],
  ['D12', snapshot, 'liveLinkAgent(deps.agentOf, link)', 'link.agent'],
  ['D12', snapshot, 'liveLinkAgent(deps.agentOf, link)', 'liveLinkAgent(link, deps.agentOf)'],
  [
    'D13',
    'nipcat-bot-focus.ts',
    'nipcatBotFocusEnabled !== false',
    'nipcatBotFocusEnabled === true'
  ],
  [
    'D14',
    'BotsSettingsPane.tsx',
    '<NipcatBotFocusRow settings={settings} updateSettings={updateSettings} />',
    'null'
  ],
  ['D15', 'bot-preamble.ts', 'applyNipcatBotFocusRulesBlock(', 'identityBlock('],
  ['D16', 'nipcat-bot-focus-rules.ts', "agent !== 'antigravity'", "agent !== 'codex'"],
  ['D17', notes, 'focusUnansweredQuestionNote(', 'identityNote('],
  ['D18', 'bot-turn-ended.ts', '../nipcat-bot-active-work', '../work/bot-active-work-read'],
  ['D19', 'nipcat-bot-active-work.ts', 'laneId: lane.laneId,', ''],
  ['D20', 'bot-work-record.ts', 'filterNipcatWorkRows(', 'identityRows('],
  ['D21', 'nipcat-bot-focus-session.ts', 'workGate.commit(delivery)', ''],
  ['D22', 'bot-chat-host-deps.ts', 'decorateBotSessionHostDeps(', 'identityHostDeps(']
])('%s rejects %s mutation of %s to %s', (id, name, before, after) => {
  const target = manifest.anchors[id].paths.find((path) => path.endsWith(`/${name}`))
  const original = readFileSync(target, 'utf8')
  const changed = original.replace(before, after)
  expect(changed).not.toBe(original)
  expect(ts.createSourceFile(target, changed, ts.ScriptTarget.Latest).parseDiagnostics).toEqual([])
  const failures = checkAnchors((path) => (path === target ? changed : readFileSync(path, 'utf8')))
  expect(failures.map((failure) => failure.id)).toEqual([id])
})
