import { runProcess } from '@orca/process-host'
import { constants } from 'node:fs'
import { access, lstat, realpath, statfs } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isNipcatStableVersion } from '#shared/updater/release-channel'
import { getDesktopCoreOwnerStatus } from '../../../startup/desktop-core-owner-store'
import { recordUpdaterLifecycle } from '../../updater-lifecycle-diagnostics'
import { isValidEd25519PublicKey, releaseKeyConfigured } from './release-artifact'

export type Signature = {
  fingerprint: string
  signer: string
  requirement: string
  cdhash: string
  native: boolean
}
export type Destination = {
  target: string
  parentID: string
  oldID: string
  helper: string
  keychain: string
  signature: Signature
}
export type Capability =
  | { kind: 'native'; reason: 'available' }
  | { kind: 'local-resign'; reason: 'available'; destination: Destination }
  | { kind: 'unknown'; reason: 'mac-probing' }
  | {
      kind: 'manual'
      reason:
        | 'mac-unsafe-path'
        | 'mac-signature'
        | 'mac-keychain'
        | 'mac-release-key'
        | 'mac-source'
        | 'mac-recovery'
    }

export const cleanEnv = {
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  HOME: homedir(),
  ...(process.env.ORCA_BACKGROUND_LAUNCH === '1' ? { ORCA_BACKGROUND_LAUNCH: '1' } : {})
}

const SAFE_PROBE_ERROR_MESSAGES = new Set([
  'Unsafe path',
  'Volume mismatch',
  'Requires writable APFS',
  'Invalid application path',
  'Unsafe application path',
  'Invalid signature'
])

const KNOWN_HELPER_ERROR_CODES = new Set([
  'invalid-signature',
  'keychain-locked',
  'key-unavailable',
  'partition-denied'
])

function sanitizeCommandFailureDetail(
  tool: string,
  result: { code: number | null; timedOut: boolean; outputTruncated?: boolean; stderr: string }
): string {
  if (result.timedOut) {
    return `${tool}:timeout`
  }
  if (result.outputTruncated) {
    return `${tool}:output-truncated`
  }
  const firstLine = result.stderr.trim().split(/\r?\n/, 1)[0]?.trim() ?? ''
  if (KNOWN_HELPER_ERROR_CODES.has(firstLine)) {
    return `${tool}:${firstLine}`
  }
  return `${tool}:exit-${result.code ?? 'signal'}`
}

function extractProbeFailureDetail(error: unknown): string {
  if (
    error instanceof Error &&
    'probeDetail' in error &&
    typeof error.probeDetail === 'string' &&
    error.probeDetail.length > 0
  ) {
    return error.probeDetail
  }
  if (error instanceof Error) {
    if ('code' in error && typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code)) {
      return `errno:${error.code}`
    }
    if (SAFE_PROBE_ERROR_MESSAGES.has(error.message)) {
      return error.message.toLowerCase().replaceAll(' ', '-')
    }
  }
  return 'unknown'
}

export async function command(program: string, args: string[], timeoutMs = 30000): Promise<string> {
  const result = await runProcess({
    program,
    args,
    env: cleanEnv,
    cwd: '/',
    timeoutMs,
    maxOutputBytes: 256 * 1024,
    killOnOutputLimit: true
  })
  if (result.code !== 0 || result.timedOut || result.outputTruncated) {
    const tool = program.split('/').pop() ?? 'command'
    const error = Object.assign(new Error(`macOS update check failed: ${tool}`), {
      probeDetail: sanitizeCommandFailureDetail(tool, result)
    })
    throw error
  }
  return result.stdout.trim()
}

export async function requireInstallerV2(helper: string): Promise<void> {
  if (
    (await realpath(helper)) !== helper ||
    !(await lstat(helper)).isFile() ||
    (await command(helper, ['protocol'], 5000).catch(() => null)) !== '2'
  ) {
    throw Object.assign(
      new Error('Incompatible macOS installer protocol; install this release manually'),
      {
        probeDetail: 'incompatible-installer-protocol'
      }
    )
  }
}

export function appBundle(executable: string): string {
  const target = dirname(dirname(dirname(executable)))
  if (!target.endsWith('.app') || dirname(executable) !== join(target, 'Contents/MacOS')) {
    throw new Error('Invalid application path')
  }
  return target
}

export async function directoryID(path: string): Promise<string> {
  const stat = await lstat(path, { bigint: true })
  if (!stat.isDirectory() || (await realpath(path)) !== path) {
    throw new Error('Unsafe application path')
  }
  return `${stat.dev}:${stat.ino}`
}

export async function inspect(helper: string, path: string, deep = false): Promise<Signature> {
  const args = deep ? ['inspect', '--deep', path] : ['inspect', path]
  const data: Signature = JSON.parse(await command(helper, args, deep ? 120000 : 30000))
  if (
    !/^[a-f0-9]{64}$/.test(data.fingerprint) ||
    !/^[a-f0-9]{40}$/.test(data.signer) ||
    !data.cdhash ||
    !data.requirement ||
    typeof data.native !== 'boolean'
  ) {
    throw new Error('Invalid signature')
  }
  return data
}

export function allowsMacDesktopTrial(): boolean {
  const { appliedOwner, configuredEnabled } = getDesktopCoreOwnerStatus()
  return appliedOwner !== 'backend' && !configuredEnabled
}

export async function probeMac(
  packaged: boolean,
  current: string,
  options: {
    executable?: string
    keychain?: string
    keyConfigured?: boolean
    publicKey?: string
  } = {}
): Promise<Capability> {
  if (process.platform !== 'darwin' || !packaged || process.getuid?.() === 0) {
    return { kind: 'manual', reason: 'mac-source' }
  }
  let reason: Extract<Capability, { kind: 'manual' }>['reason'] = 'mac-unsafe-path'
  try {
    const executable = options.executable ?? process.execPath
    const target = appBundle(executable)
    const parent = dirname(target)
    const helper = join(target, 'Contents/MacOS/orca-mac-update')
    if (
      target.includes('/AppTranslocation/') ||
      target.startsWith('/Volumes/') ||
      (await realpath(executable)) !== executable ||
      (await realpath(helper)) !== helper
    ) {
      throw new Error('Unsafe path')
    }
    const oldID = await directoryID(target)
    const parentID = await directoryID(parent)
    await Promise.all([target, parent].map((path) => access(path, constants.W_OK | constants.X_OK)))
    if (oldID.split(':')[0] !== parentID.split(':')[0]) {
      throw new Error('Volume mismatch')
    }
    reason = 'mac-signature'
    await command('/usr/bin/codesign', ['--verify', '--strict', target], 60000)
    const shallowSignature = await inspect(helper, target)
    if (shallowSignature.native) {
      return { kind: 'native', reason: 'available' }
    }
    // Match main.swift deep nested-code validation before downloading ~300MB.
    await command(
      '/usr/bin/codesign',
      ['--verify', '--deep', '--strict', '--all-architectures', target],
      120000
    )
    const signature = await inspect(helper, target, true)
    if (signature.native) {
      return { kind: 'native', reason: 'available' }
    }
    reason = 'mac-source'
    await requireInstallerV2(helper)
    if (
      process.arch !== 'arm64' ||
      !allowsMacDesktopTrial() ||
      !isNipcatStableVersion(current) ||
      (await command('/usr/bin/plutil', [
        '-extract',
        'NipcatUpdateRepository',
        'raw',
        '-o',
        '-',
        join(target, 'Contents/Info.plist')
      ])) !== 'NipcatStudio/orca'
    ) {
      return { kind: 'manual', reason }
    }
    const hasValidKey =
      options.publicKey !== undefined
        ? isValidEd25519PublicKey(options.publicKey)
        : (options.keyConfigured ?? releaseKeyConfigured)
    if (!hasValidKey) {
      return { kind: 'manual', reason: 'mac-release-key' }
    }
    reason = 'mac-unsafe-path'
    const fs = await statfs(parent)
    if (fs.type >>> 0 !== 0x1a || fs.bavail * fs.bsize < 256 * 1024 ** 2) {
      throw new Error('Requires writable APFS')
    }
    reason = 'mac-keychain'
    const keychain = options.keychain ?? join(homedir(), 'Library/Keychains/login.keychain-db')
    await command(helper, ['key', keychain, signature.fingerprint], 10000)
    return {
      kind: 'local-resign',
      reason: 'available',
      destination: { target, helper, oldID, parentID, keychain, signature }
    }
  } catch (error) {
    try {
      recordUpdaterLifecycle(
        'macos_local_resign_probe_failed',
        { reason, detail: extractProbeFailureDetail(error) },
        { level: 'warn', message: 'macOS local-resign capability probe fell back to manual' }
      )
    } catch {
      // Ignore diagnostics failure so capability fallback contract is never broken.
    }
    return { kind: 'manual', reason }
  }
}
