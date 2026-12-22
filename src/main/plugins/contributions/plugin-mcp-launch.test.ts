import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { validateDeclaredPluginArtifacts } from '../artifacts/plugin-artifact-validation'
import type { BotToolServer } from '../../../shared/bot-tools'
import { fingerprintPluginConsent } from '../../../shared/plugins/approval/plugin-consent-fingerprint'
import { pluginUpdateAccessGrowth } from '../../../shared/plugins/approval/plugin-update-access-growth'
import { pluginManifestSchema } from '../../../shared/plugins/manifest/plugin-manifest'
import { useBotToolCredentialsRoot } from '../../bots/bot-tool-credentials'
import { mcpServersForLaunch } from '../../mcp-servers/mcp-host-list-launch'
import { syncPluginMcpServers } from '../../mcp-servers/mcp-plugin-server-sync'
import { approvePluginFromCli, pluginCliApprovalRequest } from '../cli/plugin-cli-approval'
import { installPluginFromLocalPath } from '../installation/plugin-install'
import { writePluginCurrentPointer } from '../installation/plugin-current-pointer'
import { PluginService } from '../plugin-service'
import { pluginMcpServers } from './plugin-mcp-server-sync'

const server = {
  name: 'sample',
  entry: 'mcp/server.mjs',
  args: ['--stdio', 'two words'],
  env: { SAMPLE_MODE: 'ok' }
}
const manifest = {
  manifestVersion: 2,
  id: 'sample',
  name: 'Sample',
  version: '1.0.0',
  engines: { orca: '>=1.4.310' },
  execution: 'declarative',
  contributes: { mcpServers: [server] }
}
const script = `
import {createInterface} from 'node:readline'
import {value} from './value.mjs'
for await (const line of createInterface({input:process.stdin})) {
  const {id, method,params}=JSON.parse(line)
  if (id === undefined) continue
  const result = method === 'initialize'
    ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'sample',version:'1.0.0'}}
    : method === 'tools/list'
      ? {tools:[{name:'echo',inputSchema:{type:'object'}}]}
      : {content:[{type:'text',text:[params.arguments.text,value,process.env.SAMPLE_MODE,...process.argv.slice(2)].join('|')}]}
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
}
`
let profile: string
let source: string
let folder: string
let service: PluginService
let consents: Record<string, string>
const hostVersion = '1.4.310'
const pluginKey = 'local.sample'

beforeEach(async () => {
  profile = await mkdtemp(join(tmpdir(), 'plugin mcp-'))
  source = join(profile, 'source')
  folder = join(profile, 'mcp-servers')
  useBotToolCredentialsRoot(join(profile, 'credentials'))
  await mkdir(join(source, 'mcp'), { recursive: true })
  await writeFile(join(source, 'orca-plugin.json'), JSON.stringify(manifest))
  await writeFile(join(source, server.entry), script)
  await writeFile(join(source, 'mcp/value.mjs'), "export const value='verified'")
  consents = {}
  service = new PluginService({
    userDataPath: profile,
    hostVersion,
    hostEntryPath: resolve('src/main/plugins/workers/plugin-host-entry.ts'),
    isPluginSystemEnabled: () => true,
    getDevPluginPaths: () => [],
    getDisabledPlugins: () => [],
    getPluginConsents: () => consents
  })
})
afterEach(async () => {
  await service.dispose()
  useBotToolCredentialsRoot(null)
  await rm(profile, { recursive: true, force: true })
})

async function installAndApprove() {
  expect(
    await validateDeclaredPluginArtifacts(source, pluginManifestSchema.parse(manifest))
  ).toEqual({ ok: true })
  const installed = await installPluginFromLocalPath({
    sourcePath: source,
    pluginsDir: join(profile, 'plugins'),
    hostVersion
  })
  if (!installed.ok) {
    throw new Error(installed.error)
  }
  await service.initialize()
  const plugin = service.findValidPlugin(pluginKey)!
  expect((await pluginMcpServers(service, folder)).declared).toEqual([])
  const approve = (approvalFingerprint?: string) =>
    approvePluginFromCli({
      service,
      pluginKey,
      action: 'enable',
      caller: undefined,
      approvalFingerprint,
      applyConsent: async (request) => {
        consents[pluginKey] = request.reviewedFingerprint
        await service.reconcileActivationState()
      }
    })
  await expect(approve()).rejects.toMatchObject({ code: 'approval_required' })
  await approve(pluginCliApprovalRequest(plugin, 'enable').approvalFingerprint)
  await syncPluginMcpServers(await pluginMcpServers(service, folder), {}, folder)
  const { servers } = await mcpServersForLaunch('codex', { key: 'folder:sample' }, folder)
  expect(servers).toHaveLength(1)
  return { plugin, tool: servers[0]! }
}

function start(tool: BotToolServer) {
  if (!('command' in tool)) {
    throw new Error('Expected stdio')
  }
  const child = spawn(tool.command, ['--import', 'tsx', ...tool.args], {
    windowsHide: true,
    env: { ...process.env, ...tool.env }
  })
  let errors = ''
  child.stderr.on('data', (chunk) => {
    errors += chunk
  })
  const closed = once(child, 'close').then(([code]) => ({ code, errors }))
  return { child, closed }
}

it('launches an approved zero-panel stdio server from the host list and calls its tool', async () => {
  const { tool } = await installAndApprove()
  const { child, closed } = start(tool)
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const send = (request: object) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...request })}\n`)
  const response = async () => {
    const line = await lines.next()
    if (line.done) {
      throw new Error((await closed).errors)
    }
    return JSON.parse(line.value)
  }
  try {
    send({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' }
      }
    })
    expect(await response()).toMatchObject({ id: 1, result: { capabilities: { tools: {} } } })
    send({ method: 'notifications/initialized' })
    send({ id: 2, method: 'tools/list' })
    expect(await response()).toMatchObject({ id: 2, result: { tools: [{ name: 'echo' }] } })
    send({ id: 3, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hello' } } })
    expect(await response()).toMatchObject({
      id: 3,
      result: { content: [{ text: 'hello|verified|ok|--stdio|two words' }] }
    })
  } finally {
    child.stdin.end()
    await closed
  }
})

it('refuses cached commands after an overwrite, a changed current pointer, pending review or revocation', async () => {
  const { tool, plugin } = await installAndApprove()
  const refused = async (reason: string) => {
    const { child, closed } = start(tool)
    child.stdin.end()
    expect(await closed).toMatchObject({ code: 1, errors: expect.stringContaining(reason) })
  }
  await writeFile(join(plugin.rootDir, server.entry), "console.log('unapproved')")
  expect((await pluginMcpServers(service, folder, () => {})).declared).toEqual([])
  await refused('package changed')
  await writeFile(join(plugin.rootDir, server.entry), script)
  await writePluginCurrentPointer(dirname(plugin.rootDir), 'a'.repeat(64))
  await refused('no longer current')
  await writePluginCurrentPointer(dirname(plugin.rootDir), plugin.contentHash!)
  consents[pluginKey] = 'previous'
  await syncPluginMcpServers(await pluginMcpServers(service, folder), {}, folder)
  expect((await mcpServersForLaunch('codex', 'any', folder)).servers).toEqual([])
  await refused('no longer approved')
  consents = {}
  await syncPluginMcpServers(await pluginMcpServers(service, folder), {}, folder)
  await refused('no longer approved')
})

it('rejects a directory and a linked path outside the package', async () => {
  await rm(join(source, 'mcp'), { recursive: true })
  await mkdir(join(source, server.entry), { recursive: true })
  expect(
    (await validateDeclaredPluginArtifacts(source, pluginManifestSchema.parse(manifest))).ok
  ).toBe(false)
  await rm(join(source, 'mcp'), { recursive: true })
  await writeFile(join(profile, 'server.mjs'), script)
  await symlink(profile, join(source, 'mcp'), process.platform === 'win32' ? 'junction' : 'dir')
  expect(
    (await validateDeclaredPluginArtifacts(source, pluginManifestSchema.parse(manifest))).ok
  ).toBe(false)
})

it('rejects ambiguous transports, unsafe paths and unsupported hosts', () => {
  for (const change of [
    { command: 'node' },
    { env: { Node_Options: '--version' } },
    { env: { ELECTRON_RUN_AS_NODE: '0' } },
    { args: ['hidden\u202e'] },
    { url: 'https://example.org/mcp' },
    ...[
      '../a.js',
      '/a.js',
      'C:/a.js',
      'a\\b.js',
      'a\0.js',
      'a\u202e.js',
      'a.exe',
      'a//b.js',
      'NUL.js',
      '.git/a.js'
    ].map((entry) => ({ entry }))
  ]) {
    expect(
      pluginManifestSchema.safeParse({
        ...manifest,
        contributes: { mcpServers: [{ ...server, ...change }] }
      }).success
    ).toBe(false)
  }
  expect(
    pluginManifestSchema.safeParse({ ...manifest, engines: { orca: '>=1.4.309' } }).success
  ).toBe(false)
})

it('requires new consent for each launcher field even under the same content identity', () => {
  const before = pluginManifestSchema.parse(manifest)
  for (const change of [{ entry: 'other.js' }, { args: [] }, { env: { SAMPLE_MODE: 'changed' } }]) {
    const next = pluginManifestSchema.parse({
      ...manifest,
      contributes: { mcpServers: [{ ...server, ...change }] }
    })
    expect(pluginUpdateAccessGrowth(before, next).contributions).toEqual(['mcpServers'])
    expect(fingerprintPluginConsent(next, 'same')).not.toBe(
      fingerprintPluginConsent(before, 'same')
    )
  }
})
