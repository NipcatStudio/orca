// The GemLatch connector as an agent meets it: a real child process speaking MCP over stdio, a fake
// gateway on loopback, and a fake GemLatch CLI whose exit codes the connector has to report.
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const SERVER = fileURLToPath(
  new URL('../../../resources/connectors/gemlatch/mcp-server.mjs', import.meta.url)
)
const SECRET = `${'k'.repeat(20)}S3CRETKEYVALUE0123456789`
const TOOL_NAMES = [
  'gemlatch_gateway_status',
  'gemlatch_gateway_registration',
  'gemlatch_delegate',
  'gemlatch_wait',
  'gemlatch_task_status',
  'gemlatch_doctor'
]

/** A GemLatch CLI stand-in: prints a report and exits with the code the case names. */
const FAKE_CLI = `
const args = process.argv.slice(2)
const command = args[0] === 'task' ? 'task status' : args[0]
const caseName = process.env.FAKE_CASE ?? 'completed'
// A CLI that prints the endpoint with its key is the case redaction has to survive.
console.error('gateway ready at http://127.0.0.1:3006/mcp/' + process.env.FAKE_SECRET)
const cases = {
  completed: [0, { task_id: 't-ok', status: 'completed', chat_url: 'https://gemini.google.com/app/a' }],
  needs_human: [4, { task_id: 't-human', status: 'needs_human' }],
  unreported: [7, { task_id: 't-unreported', status: 'completed_unreported' }],
  rate_limited: [15, { task_id: 't-rate', status: 'rate_limited', retry_after_sec: 42 }]
}
const [exitCode, report] = cases[caseName]
console.log(JSON.stringify({ ...report, command }))
process.exit(exitCode)
`

const temporaryDirectories = []
const runningServers = []

function scratch() {
  const directory = mkdtempSync(join(tmpdir(), 'gemlatch-connector-test-'))
  temporaryDirectories.push(directory)
  return directory
}

function writeConfig(directory, config) {
  const path = join(directory, 'gemlatch-connector.json')
  writeFileSync(path, JSON.stringify(config, null, 2))
  return path
}

async function fakeGateway(health) {
  const server = createServer((request, response) => {
    if (request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(health))
      return
    }
    response.writeHead(404)
    response.end('{}')
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  return { server, port: server.address().port }
}

/** One MCP session: writes request lines and resolves each answer by id. */
function startSession(configPath, env = {}) {
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      ORCA_GEMLATCH_CONFIG: configPath,
      ORCA_GEMLATCH_CLI: process.execPath,
      FAKE_SECRET: SECRET,
      ...env
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  runningServers.push(child)
  const waiting = new Map()
  let lastId = 0
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (line.trim() === '') {
      return
    }
    const message = JSON.parse(line)
    const resolve = waiting.get(message.id)
    if (resolve) {
      waiting.delete(message.id)
      resolve(message)
    }
  })
  const send = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++lastId
      waiting.set(id, resolve)
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 20_000)
      waiting.set(id, (message) => {
        clearTimeout(timer)
        resolve(message)
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  return {
    initialize: () => send('initialize', { protocolVersion: '2025-06-18', capabilities: {} }),
    listTools: () => send('tools/list', {}),
    callTool: (name, args = {}) => send('tools/call', { name, arguments: args }),
    close: () => child.kill()
  }
}

async function connected(configPath, env) {
  const session = startSession(configPath, env)
  await session.initialize()
  return session
}

/** The JSON payload a tool call carries in its single text content block. */
function payload(message) {
  const text = message.result.content[0].text
  return { text, data: JSON.parse(text) }
}

afterEach(() => {
  for (const child of runningServers.splice(0)) {
    child.kill('SIGKILL')
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('GemLatch connector over MCP', () => {
  it('offers the six GemLatch tools and nothing else, with the verified facts in their text', async () => {
    const directory = scratch()
    const cliPath = join(directory, 'fake-gemlatch.mjs')
    writeFileSync(cliPath, FAKE_CLI)
    chmodSync(cliPath, 0o755)
    const keyPath = join(directory, 'secret.key')
    writeFileSync(keyPath, `${SECRET}\n`)
    const configPath = writeConfig(directory, {
      cli: process.execPath,
      cliArgs: [cliPath],
      keyFile: keyPath,
      gatewayUrl: 'http://127.0.0.1:1'
    })
    const session = startSession(configPath)
    const initialized = await session.initialize()
    expect(initialized.result.serverInfo.name).toBe('gemlatch-connector')

    const listed = await session.listTools()
    const tools = listed.result.tools
    expect(tools.map((tool) => tool.name).sort()).toEqual([...TOOL_NAMES].sort())
    const everyDescription = tools.map((tool) => tool.description).join('\n')
    // The behaviours a caller gets wrong when nobody writes them down.
    expect(everyDescription).toContain('workspace_snapshot')
    expect(everyDescription).toMatch(/Allow\/Deny card/)
    expect(everyDescription).toContain('completed_unreported')
    expect(everyDescription).toContain('retry_after_sec')
    expect(everyDescription).toContain('new-chat')
  })

  it('reports each GemLatch exit code as that outcome, and never leaks the gateway key', async () => {
    const directory = scratch()
    const cliPath = join(directory, 'fake-gemlatch.mjs')
    writeFileSync(cliPath, FAKE_CLI)
    const keyPath = join(directory, 'secret.key')
    writeFileSync(keyPath, `${SECRET}\n`)
    const configPath = writeConfig(directory, {
      cli: process.execPath,
      cliArgs: [cliPath],
      keyFile: keyPath,
      gatewayUrl: 'http://127.0.0.1:1'
    })

    const expectations = [
      ['completed', 0, 'completed', false],
      ['needs_human', 4, 'needs_human', true],
      ['unreported', 7, 'completed_unreported', false],
      ['rate_limited', 15, 'rate_limited', false]
    ]
    for (const [caseName, exitCode, reason, human] of expectations) {
      const session = await connected(configPath, { FAKE_CASE: caseName })
      const answer = await session.callTool('gemlatch_delegate', { prompt: 'refactor the parser' })
      const { text, data } = payload(answer)
      expect(data.exit_code).toBe(exitCode)
      expect(data.reason).toBe(reason)
      expect(data.needs_human).toBe(human)
      expect(text).not.toContain(SECRET)
      expect(text).not.toContain(`/mcp/${SECRET}`)
      if (reason === 'rate_limited') {
        expect(data.retry_after_sec).toBe(42)
        expect(data.next_step).toContain('retry in 42s')
      }
      // A card is never the agent's to answer.
      if (human) {
        expect(data.human_action).toMatch(/Only a human can answer it/)
      }
      session.close()
    }
  })

  it('refuses a delegate call that gives both a prompt and a task file', async () => {
    const directory = scratch()
    const cliPath = join(directory, 'fake-gemlatch.mjs')
    writeFileSync(cliPath, FAKE_CLI)
    const configPath = writeConfig(directory, {
      cli: process.execPath,
      cliArgs: [cliPath],
      gatewayUrl: 'http://127.0.0.1:1'
    })
    const session = await connected(configPath)
    const answer = await session.callTool('gemlatch_delegate', {
      prompt: 'a',
      taskFile: '/tmp/task.md'
    })
    expect(answer.result.isError).toBe(true)
    expect(payload(answer).data.reason).toBe('invalid_arguments')
  })

  it('reads the gateway health and the key file mode, handing back no key', async () => {
    const directory = scratch()
    const keyPath = join(directory, 'secret.key')
    writeFileSync(keyPath, `${SECRET}\n`)
    chmodSync(keyPath, 0o600)
    const gateway = await fakeGateway({
      status: 'ok',
      version: '0.6.1',
      tools: 10,
      delegate: true,
      root: '/tmp/project',
      fs_mode: 'sandbox',
      redaction: true
    })
    const configPath = writeConfig(directory, {
      cli: process.execPath,
      keyFile: keyPath,
      gatewayUrl: `http://127.0.0.1:${gateway.port}`
    })
    const session = await connected(configPath)
    const { text, data } = payload(await session.callTool('gemlatch_gateway_status'))
    gateway.server.close()

    expect(data.ok).toBe(true)
    expect(data.gateway.version).toBe('0.6.1')
    expect(data.gateway.tools).toBe(10)
    expect(data.gateway.delegate_enabled).toBe(true)
    expect(data.key_file.found).toBe(true)
    const mode = process.platform === 'win32' ? statSync(keyPath).mode & 0o777 : 0o600
    expect(data.key_file.mode).toBe(`0${mode.toString(8)}`)
    expect(text).not.toContain(SECRET)
  })

  it('masks the gateway key in both registrations and says a tunnel is the operator work', async () => {
    const directory = scratch()
    const keyPath = join(directory, 'secret.key')
    writeFileSync(keyPath, `${SECRET}\n`)
    const configPath = writeConfig(directory, {
      cli: process.execPath,
      keyFile: keyPath,
      gatewayUrl: 'http://127.0.0.1:3006'
    })
    const session = await connected(configPath)
    const { text, data } = payload(
      await session.callTool('gemlatch_gateway_registration', { target: 'both' })
    )

    const [gemini, orca] = data.registrations
    expect(gemini.endpoint).toBe('http://127.0.0.1:3006/mcp/***')
    expect(gemini.transport).toBe('streamable-http')
    expect(gemini.caveats.join('\n')).toMatch(/public HTTPS/)
    expect(orca.transport).toBe('stdio')
    expect(orca.command).toBe(process.execPath)
    expect(orca.secret_handling).toMatch(/no secret/)
    expect(text).not.toContain(SECRET)
  })

  it('says the gateway is unreachable instead of failing the call', async () => {
    const directory = scratch()
    const configPath = writeConfig(directory, {
      cli: process.execPath,
      gatewayUrl: 'http://127.0.0.1:1'
    })
    const session = await connected(configPath)
    const answer = await session.callTool('gemlatch_gateway_status')
    expect(answer.result.isError).toBeUndefined()
    expect(payload(answer).data.gateway.reachable).toBe(false)
  })
})
