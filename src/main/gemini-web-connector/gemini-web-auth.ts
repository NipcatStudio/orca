import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { BridgeMachineInfo } from '../local-bridge-connector/local-bridge-tickets'

export const GEMINI_WEB_SECRET_KEY_LENGTH = 43
const SECRET_KEY_PATTERN = /^[A-Za-z0-9_-]{32,128}$/

export type GeminiWebConnectionInfo = {
  connector: 'orca-gemini-web'
  machine: BridgeMachineInfo
  host: '127.0.0.1'
  port: number
  mcpPath: string
  localMcpUrl: string
  healthUrl: string
  ngrokCommand: string
  cloudflaredCommand: string
  updatedAt: string
}

async function atomicWritePrivateFile(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const temp = `${filePath}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, content, { mode: 0o600 })
    await rename(temp, filePath)
    if (process.platform !== 'win32') {
      await chmod(filePath, 0o600).catch(() => undefined)
    }
  } catch (error) {
    await unlink(temp).catch(() => undefined)
    throw error
  }
}

export async function loadOrCreateGeminiWebSecretKey(
  stateDir: string,
  rotate = false
): Promise<string> {
  const keyFile = path.join(stateDir, 'secret.key')
  if (!rotate) {
    try {
      const existing = (await readFile(keyFile, 'utf8')).trim()
      if (SECRET_KEY_PATTERN.test(existing)) {
        return existing
      }
    } catch {
      // Create a fresh key when missing or unreadable.
    }
  }
  const fresh = randomBytes(32).toString('base64url')
  await atomicWritePrivateFile(keyFile, `${fresh}\n`)
  return fresh
}

export async function loadOrCreateGeminiWebMachineInfo(
  stateDir: string,
  overrideName?: string
): Promise<BridgeMachineInfo> {
  const machineFile = path.join(stateDir, 'machine.json')
  const hostname = os.hostname()
  const envName = overrideName?.trim() || process.env.ORCA_GEMINI_WEB_MACHINE_NAME?.trim()
  let id: string | undefined
  let savedName: string | undefined
  try {
    const parsed = JSON.parse(await readFile(machineFile, 'utf8')) as {
      id?: string
      name?: string
    }
    if (typeof parsed.id === 'string' && parsed.id.trim()) {
      id = parsed.id.trim()
    }
    if (typeof parsed.name === 'string' && parsed.name.trim()) {
      savedName = parsed.name.trim()
    }
  } catch {
    // Initialize machine identity on first start.
  }
  const machine: BridgeMachineInfo = {
    id: id ?? randomUUID(),
    name: envName || savedName || hostname,
    hostname,
    platform: process.platform
  }
  if (!id || (envName && envName !== savedName)) {
    await atomicWritePrivateFile(machineFile, `${JSON.stringify(machine, null, 2)}\n`).catch(
      () => undefined
    )
  }
  return machine
}

export async function writeGeminiWebConnectionInfo(
  stateDir: string,
  info: GeminiWebConnectionInfo
): Promise<void> {
  const filePath = path.join(stateDir, 'connection.json')
  await atomicWritePrivateFile(filePath, `${JSON.stringify(info, null, 2)}\n`).catch(
    () => undefined
  )
}

export function verifyGeminiWebSecretKey(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) {
    return false
  }
  return timingSafeEqual(a, b)
}

export function isAllowedGeminiWebOrigin(origin: string | undefined, port: number): boolean {
  if (!origin) {
    return true
  }
  const normalized = origin.trim().replace(/\/+$/, '').toLowerCase()
  return (
    normalized === 'https://gemini.google.com' ||
    normalized === 'https://gemini.google.com:443' ||
    normalized === `http://127.0.0.1:${port}` ||
    normalized === `http://localhost:${port}`
  )
}
