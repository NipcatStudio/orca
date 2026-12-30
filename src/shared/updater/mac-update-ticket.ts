import { runProcessSync } from '@orca/process-host'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  isProcessAlive,
  macCoordinationRoot
} from '../remote-runtime/serve-supervisor/serve-bundle-coordination'

export const coordinationDir = (home: string): string =>
  join(macCoordinationRoot(home), 'bundle-coordination')

export function directoryIdentity(path: string): string {
  const info = lstatSync(path, { bigint: true })
  if (!info.isDirectory() || realpathSync(path) !== path) {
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

export function readMacTicket(bundle: string, home = homedir()): MacTicket | null {
  let target, parentID, descriptor
  try {
    target = realpathSync(bundle)
    parentID = directoryIdentity(dirname(target))
    const path = join(coordinationDir(home), `nipcat-v2-${parentID}-${basename(target)}.json`)
    if (realpathSync(path) !== path) {
      throw new Error('Unsafe update ticket path')
    }
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw error
  }
  let ticket: MacTicket
  try {
    const info = fstatSync(descriptor)
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > 65536 ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077
    ) {
      throw new Error('Unsafe update ticket')
    }
    ticket = JSON.parse(readFileSync(descriptor, 'utf8'))
  } finally {
    closeSync(descriptor)
  }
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

export function recoverMacLaunch(
  bundle: string,
  caller: 'desktop' | 'cli',
  home = homedir()
): 'allow' | 'busy' | 'relaunch' {
  let ticket: MacTicket | null
  try {
    ticket = readMacTicket(bundle, home)
  } catch {
    console.error('[update] Cannot read macOS update ticket; continuing ordinary launch')
    return 'allow'
  }
  if (!ticket || !blocksDesktop(ticket)) {
    return 'allow'
  }
  const { target, txid, oldID } = ticket.plan
  try {
    const before = directoryIdentity(target)
    const result = runProcessSync({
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
    const after = directoryIdentity(target)
    if (before !== after && after === oldID) {
      return 'relaunch'
    }
    const current = readMacTicket(target, home)
    if (current && blocksDesktop(current) && current.plan.txid !== txid) {
      return 'busy'
    }
    if (result.code !== 0 || !current || blocksDesktop(current) || current.state === 'manual') {
      console.error(
        '[update] macOS update needs manual recovery; check bundle-coordination/nipcat-v2-*.json'
      )
    }
  } catch {
    console.error(
      '[update] Cannot recover macOS update; check bundle-coordination/nipcat-v2-*.json'
    )
  }
  return 'allow'
}

export function admitDesktop(
  ticket: MacTicket | null,
  profile: string,
  version: string,
  argv: readonly string[]
): MacTicket | null {
  const claims = argv.filter((arg) => arg.startsWith(trialArg))
  if (!claims.length && !blocksDesktop(ticket)) {
    return null
  }
  if (!ticket || ticket.state !== 'trial' || !isProcessAlive(ticket.writerPID)) {
    throw new Error('Installation in progress or needs recovery')
  }
  const { plan, instance } = ticket
  if (
    claims.length !== 1 ||
    claims[0] !== `${trialArg}${plan.txid}:${plan.nonce}` ||
    realpathSync(profile) !== plan.profile ||
    version !== plan.version ||
    directoryIdentity(plan.target) !== plan.newID ||
    (instance && instance.pid !== process.pid)
  ) {
    throw new Error('Unauthorized update trial')
  }
  return ticket
}
