import { runProcess } from '@orca/process-host'
import { constants, type Stats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { isFileMissing } from '../../errors/errno-code'
import { macCoordinationRoot } from './serve-bundle-coordination'

export const coordinationDir = (home: string): string =>
  join(macCoordinationRoot(home), 'bundle-coordination')

export async function loadDirectoryIdentity(path: string): Promise<string> {
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory() || (await realpath(path)) !== path) {
    throw new Error('Unsafe transaction path')
  }
  return `${info.dev}:${info.ino}`
}

export type MacTicket = {
  state:
    | 'prepared'
    | 'swap_intent'
    | 'trial'
    | 'accepted'
    | 'rollback_intent'
    | 'rolled_back'
    | 'manual'
    | 'done'
  writerPID: number
  writerStart: number
  cleanupPending: boolean
  instance?: { pid: number; start: number; executable: string }
  plan: {
    schema: 2
    txid: string
    nonce: string
    version: string
    target: string
    parentID: string
    profile: string
    candidate: string
    rootID: string
    oldID: string
    newID: string
  }
}

export const recordFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

export function recordBuffer(info: Stats, legacy: boolean): Buffer {
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size > 65536 ||
    info.uid !== process.getuid?.() ||
    info.mode & (legacy ? 0o022 : 0o077)
  ) {
    throw new Error('Unsafe update record')
  }
  return Buffer.alloc(info.size + 1)
}

export function ticketPath(home: string, target: string, parentID: string): string {
  return join(coordinationDir(home), `nipcat-v2-${parentID}-${basename(target)}.json`)
}

export async function loadRecord(path: string, legacy: boolean): Promise<string> {
  if ((await realpath(path)) !== path) {
    throw new Error('Unsafe update record path')
  }
  const descriptor = await open(path, recordFlags)
  try {
    const buffer = recordBuffer(await descriptor.stat(), legacy)
    const { bytesRead } = await descriptor.read(buffer, 0, buffer.length, 0)
    if (bytesRead !== buffer.length - 1) {
      throw new Error('Changed update record')
    }
    return buffer.toString('utf8', 0, bytesRead)
  } finally {
    await descriptor.close()
  }
}

export async function loadMacTicket(bundle: string, home = homedir()): Promise<MacTicket | null> {
  try {
    const target = await realpath(bundle)
    const parentID = await loadDirectoryIdentity(dirname(target))
    const data = await loadRecord(ticketPath(home, target, parentID), false)
    return parseMacTicket(data, target, parentID)
  } catch (error) {
    if (isFileMissing(error)) {
      return null
    }
    throw error
  }
}

export function parseMacTicket(data: string, target: string, parentID: string): MacTicket {
  const ticket: MacTicket = JSON.parse(data)
  const { plan } = ticket
  if (
    plan.schema !== 2 ||
    plan.target !== target ||
    plan.parentID !== parentID ||
    ![plan.txid, plan.nonce].every(
      (value) =>
        typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)
    ) ||
    ![plan.version, plan.oldID, plan.newID, plan.profile, plan.candidate, plan.rootID].every(
      (value) => typeof value === 'string' && value.length > 0
    ) ||
    !Number.isSafeInteger(ticket.writerPID) ||
    ticket.writerPID <= 0 ||
    !Number.isSafeInteger(ticket.writerStart) ||
    ticket.writerStart <= 0 ||
    ![
      'prepared',
      'swap_intent',
      'trial',
      'accepted',
      'rollback_intent',
      'rolled_back',
      'manual',
      'done'
    ].includes(ticket.state)
  ) {
    throw new Error('Invalid update ticket')
  }
  return ticket
}

export const trialArg = '--nipcat-update='

export function blocksDesktop(ticket: MacTicket | null): boolean {
  return !!ticket && !['done', 'rolled_back', 'manual'].includes(ticket.state)
}

export async function recoverMacLaunch(
  bundle: string,
  caller: 'desktop' | 'cli',
  home = homedir()
): Promise<'allow' | 'busy' | 'relaunch' | 'unresolved'> {
  let ticket: MacTicket | null
  try {
    ticket = await loadMacTicket(bundle, home)
  } catch {
    console.error('[update] Cannot read macOS update ticket; continuing ordinary launch')
    return 'allow'
  }
  if (!ticket || !blocksDesktop(ticket)) {
    return 'allow'
  }
  const { target, txid, oldID } = ticket.plan
  try {
    const before = await loadDirectoryIdentity(target)
    const result = await runProcess({
      program: join(target, 'Contents/MacOS/orca-mac-update'),
      args: ['recover', target, txid],
      env: {
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: home,
        ...(caller === 'desktop' ? { ORCA_UPDATE_PREFLIGHT: '1' } : {}),
        ...(process.env.ORCA_BACKGROUND_LAUNCH === '1'
          ? { ORCA_BACKGROUND_LAUNCH: '1', ORCA_UPDATE_TEST_HOME: home }
          : {})
      },
      timeoutMs: 120000
    })
    if (result.code === 75 || result.stderr.trim() === 'Installer busy') {
      return 'busy'
    }
    const after = await loadDirectoryIdentity(target)
    if (before !== after && after === oldID) {
      return 'relaunch'
    }
    const current = await loadMacTicket(target, home)
    if (current && blocksDesktop(current) && current.plan.txid !== txid) {
      return 'busy'
    }
    if (result.code !== 0 || !current || blocksDesktop(current) || current.state === 'manual') {
      console.error(
        '[update] macOS update needs manual recovery; check bundle-coordination/nipcat-v2-*.json'
      )
      if (blocksDesktop(current)) {
        return 'unresolved'
      }
    }
  } catch {
    console.error(
      '[update] Cannot recover macOS update; check bundle-coordination/nipcat-v2-*.json'
    )
    return 'unresolved'
  }
  return 'allow'
}
