import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  coordinationDir,
  loadDirectoryIdentity,
  loadMacTicket,
  loadRecord,
  trialArg,
  type MacTicket
} from '#shared/remote-runtime/serve-supervisor/mac-update-ticket'
import {
  admitDesktop,
  directoryIdentity,
  readLaunchRecord,
  readMacTicket
} from './mac-update-prelock'

// COMPAT(nipcat-mac-v1): v1 installers require a single nonce; remove once v1 installers are retired.
type LegacyTrial = {
  home: string
  writerPID: number
  plan: Pick<
    MacTicket['plan'],
    'target' | 'profile' | 'version' | 'nonce' | 'candidate' | 'newID' | 'oldID' | 'rootID'
  >
}

export type DesktopTrial = MacTicket | LegacyTrial

async function loadLegacyRecord(home: string, name: string): Promise<Record<string, unknown>> {
  return JSON.parse(await loadRecord(join(coordinationDir(home), name), true))
}

function checkLegacyRecord(
  { writerPID, plan }: LegacyTrial,
  record: Record<string, unknown>,
  lock: Record<string, unknown> | null
): 'trial' | 'done' {
  const { target, candidate, nonce, profile, version, oldID, newID } = plan
  if (
    record.pid !== writerPID ||
    record.nonce !== nonce ||
    record.target !== target ||
    record.profile !== profile ||
    record.version !== version ||
    record.candidate !== candidate ||
    record.oldID !== oldID ||
    record.newID !== newID
  ) {
    throw new Error('Lost legacy trial')
  }
  if (!lock && record.state === 'verified') {
    return 'done'
  }
  if (record.state !== 'swapped' && record.state !== 'launched') {
    throw new Error('Inactive legacy trial')
  }
  if (lock) {
    if (lock.pid !== writerPID || lock.nonce !== nonce) {
      throw new Error('Lost legacy installer')
    }
    process.kill(writerPID, 0)
  }
  return 'trial'
}

export async function legacyTrialState(
  ticket: LegacyTrial,
  sent: boolean
): Promise<'trial' | 'done'> {
  const { home, plan } = ticket
  const record = await loadLegacyRecord(home, 'nipcat-transaction.json')
  const lock = sent ? null : await loadLegacyRecord(home, 'install.lock')
  if (
    (await loadMacTicket(plan.target, home)) !== null ||
    (await loadDirectoryIdentity(plan.target)) !== plan.newID ||
    (!sent &&
      (!lock ||
        (await loadDirectoryIdentity(dirname(dirname(plan.candidate)))) !== plan.rootID ||
        (await loadDirectoryIdentity(plan.candidate)) !== plan.oldID))
  ) {
    throw new Error('Lost legacy installer')
  }
  return checkLegacyRecord(ticket, record, lock)
}

export function admitMacTrial(
  target: string | null,
  profile: string,
  version: string,
  argv: readonly string[],
  home = homedir()
): DesktopTrial | null {
  const ticket = target ? readMacTicket(target, home) : null
  const claims = argv.filter((arg) => arg.startsWith(trialArg))
  const nonce = claims[0]?.slice(trialArg.length) ?? ''
  if (
    !target ||
    ticket ||
    claims.length !== 1 ||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(nonce)
  ) {
    return admitDesktop(ticket, profile, version, argv)
  }
  const dir = coordinationDir(home)
  const journal = join(dir, 'nipcat-transaction.json')
  const { candidate, pid }: Record<string, unknown> = JSON.parse(readLaunchRecord(journal, true))
  if (
    typeof candidate !== 'string' ||
    typeof pid !== 'number' ||
    !Number.isSafeInteger(pid) ||
    pid <= 1 ||
    pid > 2147483647
  ) {
    throw new Error('Invalid legacy installer')
  }
  const root = dirname(dirname(candidate))
  if (
    dirname(root) !== dirname(target) ||
    !/^\.nipcat-update-[a-zA-Z0-9]{6}$/.test(basename(root)) ||
    candidate !== join(root, 'payload/Orca.app') ||
    realpathSync(profile) !== profile
  ) {
    throw new Error('Invalid legacy staging path')
  }
  const info = lstatSync(root)
  const newID = directoryIdentity(target)
  const oldID = directoryIdentity(candidate)
  if (
    info.uid !== process.getuid?.() ||
    info.mode & 0o077 ||
    oldID === newID ||
    oldID.split(':')[0] !== newID.split(':')[0]
  ) {
    throw new Error('Unsafe legacy staging directory')
  }
  const legacy: LegacyTrial = {
    home,
    writerPID: pid,
    plan: {
      target,
      profile,
      version,
      nonce,
      candidate,
      oldID,
      newID,
      rootID: directoryIdentity(root)
    }
  }
  const lock: Record<string, unknown> = JSON.parse(
    readLaunchRecord(join(dir, 'install.lock'), true)
  )
  if (!lock || readMacTicket(target, home) !== null) {
    throw new Error('Lost legacy installer')
  }
  checkLegacyRecord(legacy, JSON.parse(readLaunchRecord(journal, true)), lock)
  return legacy
}
