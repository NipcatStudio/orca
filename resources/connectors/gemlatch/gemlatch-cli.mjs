// `gemlatch delegate | wait | task status | doctor` as the connector calls them. Every flag here
// mirrors `gemlatch <cmd> --help` of GemLatch v0.6.1; nothing is passed through a shell.
import { spawn } from 'node:child_process'
import { describeExitCode, readRetryAfterSec } from './exit-codes.mjs'
import { readGatewayKey, redactSecret } from './secrets.mjs'

const DELEGATE_TEMPLATES = new Set(['recon', 'build', 'test', 'review'])
const MAX_OUTPUT_BYTES = 256 * 1024
const MAX_COMMAND_CHARS = 400

/** The argv as one line for the tool result; a long prompt is cut, not echoed back in full. */
function commandLine(cli, args, cliArgs = []) {
  const line = [cli, ...cliArgs, ...args].join(' ')
  return line.length > MAX_COMMAND_CHARS ? `${line.slice(0, MAX_COMMAND_CHARS)}…` : line
}

function strings(value) {
  if (value === undefined || value === null || value === '') {
    return []
  }
  const list = Array.isArray(value) ? value : [value]
  return list.map((item) => String(item)).filter((item) => item.trim() !== '')
}

function wholeNumber(value) {
  if (value === undefined || value === null || value === '') {
    return undefined
  }
  const parsed = Number.parseInt(String(value), 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

export class GemlatchArgumentError extends Error {}

/** `gemlatch delegate`'s argv for one tool call; `--task-file` and `--prompt` conflict upstream. */
export function buildDelegateArgs(input, config) {
  const prompt = strings(input.prompt)[0]
  const taskFile = strings(input.taskFile)[0]
  if (prompt && taskFile) {
    throw new GemlatchArgumentError('Pass either prompt or taskFile, not both.')
  }
  if (!prompt && !taskFile) {
    throw new GemlatchArgumentError('Pass a prompt or a taskFile to delegate.')
  }
  const template = strings(input.template)[0]
  if (template && !DELEGATE_TEMPLATES.has(template)) {
    throw new GemlatchArgumentError(
      `template must be one of ${[...DELEGATE_TEMPLATES].join(', ')}.`
    )
  }
  const args = ['delegate']
  if (taskFile) {
    args.push('--task-file', taskFile)
  } else {
    args.push('--prompt', prompt)
  }
  for (const constraint of strings(input.constraint)) {
    args.push('--constraint', constraint)
  }
  for (const command of strings(input.acceptance)) {
    args.push('--acceptance', command)
  }
  for (const note of strings(input.acceptanceNote)) {
    args.push('--acceptance-note', note)
  }
  if (template) {
    args.push('--template', template)
  }
  const mention = strings(input.mention)[0] ?? config.mention
  if (mention) {
    args.push('--mention', mention.replace(/^@/, ''))
  }
  const workspace = strings(input.workspace)[0] ?? config.workspace
  if (workspace) {
    args.push('--workspace', workspace)
  }
  args.push('--port', String(wholeNumber(input.port) ?? config.gatewayPort))
  const timeoutSec = wholeNumber(input.timeoutSec)
  if (timeoutSec) {
    args.push('--timeout-sec', String(timeoutSec))
  }
  // GemLatch keeps one Gemini Web chat tab: a continued run appends to the previous one.
  args.push(input.continueChat === true ? '--continue' : '--new-chat')
  args.push('--format', 'json')
  return args
}

export function buildWaitArgs(input, config) {
  const taskId = strings(input.taskId)[0]
  if (!taskId) {
    throw new GemlatchArgumentError('Pass the taskId to wait for.')
  }
  const args = ['wait', taskId, '--port', String(wholeNumber(input.port) ?? config.gatewayPort)]
  const timeout = wholeNumber(input.timeoutSec)
  if (timeout) {
    args.push('--timeout', String(timeout))
  }
  args.push('--format', 'json')
  return args
}

export function buildTaskStatusArgs(input, config) {
  const args = ['task', 'status', '--port', String(wholeNumber(input.port) ?? config.gatewayPort)]
  const taskId = strings(input.taskId)[0]
  if (taskId) {
    args.push(taskId)
  }
  return args
}

export function buildDoctorArgs(input, config) {
  const args = [
    'doctor',
    '--port',
    String(wholeNumber(input.port) ?? config.gatewayPort),
    '--cdp-port',
    String(wholeNumber(input.cdpPort) ?? config.cdpPort),
    '--format',
    'json'
  ]
  if (input.skipCdp === true) {
    args.push('--skip-cdp')
  }
  return args
}

function parsedJson(stdout) {
  const trimmed = stdout.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return null
  }
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

/**
 * Runs GemLatch once and answers what it exited with. A timeout kills the child: the gateway keeps the
 * task, so the caller can `gemlatch_wait` for it instead of delegating it twice.
 */
export async function runGemlatch(config, args, { timeoutMs } = {}) {
  const key = readGatewayKey(config.keyFile).key
  const budget = Math.max(timeoutMs ?? config.cliTimeoutMs, 5_000)
  return await new Promise((done) => {
    let child
    try {
      child = spawn(config.cli, [...config.cliArgs, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false
      })
    } catch (error) {
      done(failedToStart(error, config.cli, args, config.cliArgs))
      return
    }
    let stdout = ''
    let stderr = ''
    const collect = (chunk, into) =>
      into.length > MAX_OUTPUT_BYTES ? into : into + chunk.toString('utf8')
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, budget)
    child.stdout?.on('data', (chunk) => {
      stdout = collect(chunk, stdout)
    })
    child.stderr?.on('data', (chunk) => {
      stderr = collect(chunk, stderr)
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      done(failedToStart(error, config.cli, args, config.cliArgs))
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      const exitCode = timedOut ? -1 : (code ?? -1)
      const safeStdout = redactSecret(stdout, key)
      const safeStderr = redactSecret(stderr, key)
      const json = parsedJson(safeStdout)
      done({
        command: commandLine(config.cli, args, config.cliArgs),
        exit_code: exitCode,
        ...(timedOut
          ? {
              reason: 'connector_timeout',
              outcome: 'failure',
              retry_after_sec: null,
              human_action: `The connector stopped waiting after ${Math.round(budget / 1000)}s. GemLatch keeps the task: call gemlatch_wait with its task id instead of delegating again.`
            }
          : describeExitCode(exitCode, { stdout: safeStdout, stderr: safeStderr })),
        stdout: safeStdout,
        stderr: safeStderr,
        json
      })
    })
  })
}

function failedToStart(error, cli, args, cliArgs = []) {
  const reason = error?.code === 'ENOENT' ? 'cli_not_found' : 'cli_spawn_failed'
  return {
    command: commandLine(cli, args, cliArgs),
    exit_code: -1,
    reason,
    outcome: 'failure',
    human_action:
      reason === 'cli_not_found'
        ? `GemLatch's CLI was not found as "${cli}". Install GemLatch or set "cli" in ${'~/.orca/gemlatch-connector.json'}.`
        : `GemLatch could not be started: ${error instanceof Error ? error.message : String(error)}`,
    stdout: '',
    stderr: '',
    json: null
  }
}

/** The task id a delegate report printed, so a wait can follow a partially reported run. */
export function readTaskId(result) {
  const fromJson =
    result.json && typeof result.json === 'object' ? (result.json.task_id ?? null) : null
  if (typeof fromJson === 'string' && fromJson !== '') {
    return fromJson
  }
  const match = `${result.stdout}\n${result.stderr}`.match(/"(?:task_id|id)"\s*:\s*"([^"]+)"/)
  return match ? match[1] : null
}

/** Exit code 15's remaining wait, when the report did not carry one. */
export function retryAfterOf(result) {
  if (typeof result.retry_after_sec === 'number') {
    return result.retry_after_sec
  }
  return readRetryAfterSec(`${result.stdout}\n${result.stderr}`)
}
