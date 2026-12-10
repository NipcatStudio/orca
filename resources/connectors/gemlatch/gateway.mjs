// Mode 1 as the connector sees it: the loopback gateway's own /health answer, and the registrations
// an operator pastes into Gemini Web's Developer Mode and into Orca's MCP settings. Neither carries
// the key: the key file is read at run time, so a registration is safe to keep in a repo.
import { readGatewayKey } from './secrets.mjs'

export const GATEWAY_SERVER_NAME = 'gemlatch-gateway'
export const CONNECTOR_SERVER_NAME = 'gemlatch'

const HEALTH_TIMEOUT_MS = 4000

function pick(source, ...keys) {
  for (const key of keys) {
    if (source && source[key] !== undefined && source[key] !== null) {
      return source[key]
    }
  }
  return null
}

/** The gateway's `/health`, trimmed to what tells an agent whether delegation can work. */
export async function probeGateway(config, { timeoutMs = HEALTH_TIMEOUT_MS } = {}) {
  const url = `${config.gatewayUrl.replace(/\/+$/, '')}/health`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { signal: controller.signal })
    const body = await response.json().catch(() => null)
    if (!response.ok) {
      return {
        reachable: false,
        url,
        http_status: response.status,
        error: 'Gateway answered with an error.'
      }
    }
    return {
      reachable: true,
      url,
      http_status: response.status,
      status: pick(body, 'status'),
      version: pick(body, 'version'),
      tools: pick(body, 'tools'),
      delegate_enabled: pick(body, 'delegate'),
      shell_exec_enabled: pick(body, 'shell_exec'),
      read_image_enabled: pick(body, 'read_image'),
      redaction: pick(body, 'redaction'),
      workspace_root: pick(body, 'root'),
      fs_mode: pick(body, 'fs_mode'),
      active_task_id: pick(body, 'active_task_id'),
      in_flight_calls: pick(body, 'in_flight_calls')
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      reachable: false,
      url,
      error: controller.signal.aborted ? `No answer within ${timeoutMs}ms.` : message
    }
  } finally {
    clearTimeout(timer)
  }
}

const GEMINI_CAVEATS = [
  'Gemini Web Developer Mode requires a public HTTPS Streamable HTTP endpoint, so register a tunnel in front of this loopback port when Google asks for one; the connector never opens one for you.',
  'Read-only tools (workspace_snapshot, code_outline, code_search, batch_read, git_diff, get_pending_task) are auto-approved in Gemini Web with no card.',
  "Every report_task_done call raises Gemini Web's native Allow/Deny card; that is why CLI delegation exits 4 (needs_human) there.",
  'Mention @<AppName> in the first message of each new Gemini Web chat, or the tools never load.'
]

/** What to paste into Gemini Web's Developer Mode: the address, transport and the key's location. */
export function gatewayRegistration(config, { includeKey = false } = {}) {
  const { key, path, mode, problem } = readGatewayKey(config.keyFile)
  const endpoint = key
    ? `${config.gatewayUrl.replace(/\/+$/, '')}/mcp/${includeKey ? key : '***'}`
    : `${config.gatewayUrl.replace(/\/+$/, '')}/mcp/<key>`
  return {
    kind: 'gemini-devmode-mcp-app',
    server_name: GATEWAY_SERVER_NAME,
    transport: 'streamable-http',
    endpoint,
    key_masked: !includeKey,
    key_file: path,
    key_file_found: Boolean(key),
    key_file_mode: mode === null ? null : `0${mode.toString(8)}`,
    ...(problem ? { key_file_problem: problem } : {}),
    print_key_hint: `The connector never returns the gateway key. To print the full URL yourself, run: node ${process.argv[1]} --print-gateway-url`,
    steps: [
      'Open gemini.google.com, then Preferences → </> Developer Mode.',
      'Add a Custom MCP App, choose Streamable HTTP, and paste the endpoint with the real 43-character key from the key file.',
      'Save, then confirm the tool count in Developer Mode matches the gateway /health "tools" number.',
      'In each new Gemini Web chat, mention the app name in the first message.'
    ],
    caveats: GEMINI_CAVEATS
  }
}

/** What to paste into Orca's MCP settings or a project MCP file: a command server, no secret inside. */
export function connectorRegistration(config) {
  return {
    kind: 'orca-mcp-server',
    server_name: CONNECTOR_SERVER_NAME,
    transport: 'stdio',
    command: process.execPath,
    args: [process.argv[1]],
    env: config.configFile ? { ORCA_GEMLATCH_CONFIG: config.configFile } : {},
    tools: [
      'gemlatch_gateway_status',
      'gemlatch_gateway_registration',
      'gemlatch_delegate',
      'gemlatch_wait',
      'gemlatch_task_status',
      'gemlatch_doctor'
    ],
    secret_handling:
      'The server reads the gateway key from the key file at run time, so this registration holds no secret and may be committed.',
    caveats: [
      'Gemini Web may ignore the nonce protocol and answer without calling report_task_done; GemLatch then exits 7 (completed_unreported) and the work must be read by a person.',
      '--new-chat does not always start a new chat: when the previous Gemini Web turn is still generating, the task lands in the same chat_url, so read chat_url before assuming a clean chat.',
      'Exit code 15 (rate_limited) carries retry_after_sec; wait that long instead of retrying immediately.'
    ]
  }
}
