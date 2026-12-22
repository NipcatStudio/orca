// Where the GemLatch connector finds GemLatch. A JSON config file wins over the environment, and the
// environment wins over loopback defaults, so no machine's gateway address is ever compiled in.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const CONFIG_FILE_NAME = 'gemlatch-connector.json'
/** GemLatch's own defaults; the host is loopback so the gateway never leaves the machine. */
export const DEFAULT_GATEWAY_HOST = '127.0.0.1'
export const DEFAULT_GATEWAY_PORT = 3006
export const DEFAULT_CDP_PORT = 9222
/** The gateway can rotate a key; a stale file is a doctor problem, not a crash. */
export const KEY_FILE_NAMES = ['secret.key', join('.runtime', 'secret.key')]

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
  }
  return undefined
}

function positiveInt(value) {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

/** Every config file the connector reads, in order; the first that exists is the one it uses. */
export function configFileCandidates(env = process.env, home = homedir()) {
  const explicit = firstString(env.ORCA_GEMLATCH_CONFIG)
  const candidates = explicit ? [resolve(explicit)] : []
  candidates.push(join(home, '.orca', CONFIG_FILE_NAME))
  return candidates
}

export function readConfigFile(candidates) {
  for (const path of candidates) {
    if (!existsSync(path)) {
      continue
    }
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      const file = parsed && typeof parsed === 'object' ? parsed : {}
      return { path, file, error: null }
    } catch (error) {
      return { path, file: {}, error: error instanceof Error ? error.message : String(error) }
    }
  }
  return { path: null, file: {}, error: null }
}

export function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(hostname)
}

/** The gateway address as a base URL, without the MCP path and without the key. */
function resolveGatewayUrl(file, env, gatewayPort) {
  const configured = firstString(file.gatewayUrl, env.ORCA_GEMLATCH_GATEWAY_URL)
  if (!configured) {
    return { url: `http://${DEFAULT_GATEWAY_HOST}:${gatewayPort}`, origin: 'default' }
  }
  const url = new URL(configured)
  if (url.pathname !== '/' && url.pathname !== '') {
    // A pasted MCP endpoint still names the gateway: keep only its origin and port.
    return { url: url.origin, origin: 'configured' }
  }
  return { url: url.origin, origin: 'configured' }
}

/** The first key file that exists, from config, environment, or beside the CLI. */
export function resolveKeyFile(file, env, cli) {
  const named = [firstString(file.keyFile, env.ORCA_GEMLATCH_KEY_FILE)]
  if (cli && isAbsolute(cli)) {
    for (const name of KEY_FILE_NAMES) {
      named.push(join(dirname(cli), name))
    }
  }
  const candidates = named.filter(Boolean).map((path) => resolve(path))
  const found = candidates.find((path) => existsSync(path))
  return { path: found ?? null, candidates }
}

export function resolveConnectorConfig({ env = process.env, home = homedir() } = {}) {
  const read = readConfigFile(configFileCandidates(env, home))
  const file = read.file
  const gatewayPort =
    positiveInt(firstString(file.port, env.ORCA_GEMLATCH_PORT)) ?? DEFAULT_GATEWAY_PORT
  const cdpPort =
    positiveInt(firstString(file.cdpPort, env.ORCA_GEMLATCH_CDP_PORT)) ?? DEFAULT_CDP_PORT
  // A bare name resolves on PATH, so `gemlatch` beside the agent's shell keeps working.
  const cli = firstString(file.cli, env.ORCA_GEMLATCH_CLI) ?? 'gemlatch'
  // Some installs run the CLI through its interpreter (`node /opt/gemlatch/cli.js`).
  const cliArgs = Array.isArray(file.cliArgs) ? file.cliArgs.map((a) => String(a)) : []
  const gateway = resolveGatewayUrl(file, env, gatewayPort)
  const keyFile = resolveKeyFile(file, env, isAbsolute(cli) ? cli : null)
  const gatewayHost = new URL(gateway.url).hostname
  return {
    cli,
    cliArgs,
    gatewayUrl: gateway.url,
    gatewayPort,
    gatewayUrlOrigin: gateway.origin,
    gatewayHost,
    gatewayIsLoopback: isLoopbackHost(gatewayHost),
    allowNonLoopback: file.allowNonLoopback === true,
    cdpPort,
    keyFile: keyFile.path,
    keyFileCandidates: keyFile.candidates,
    mention: firstString(file.mention, env.ORCA_GEMLATCH_MENTION),
    workspace: firstString(file.workspace, env.ORCA_GEMLATCH_WORKSPACE),
    cliTimeoutMs:
      positiveInt(firstString(file.cliTimeoutMs, env.ORCA_GEMLATCH_CLI_TIMEOUT_MS)) ?? 900_000,
    configFile: read.path,
    configFileError: read.error,
    home
  }
}

/** The config a tool reports: every field, with the key file path kept and the key itself absent. */
export function describeConfig(config) {
  return {
    configFile: config.configFile,
    configFileError: config.configFileError,
    cli: config.cli,
    cliArgs: config.cliArgs,
    gatewayUrl: config.gatewayUrl,
    gatewayPort: config.gatewayPort,
    gatewayIsLoopback: config.gatewayIsLoopback,
    cdpPort: config.cdpPort,
    keyFile: config.keyFile ?? config.keyFileCandidates[0] ?? null,
    keyFileFound: Boolean(config.keyFile),
    mention: config.mention ?? null,
    workspace: config.workspace ?? null
  }
}
