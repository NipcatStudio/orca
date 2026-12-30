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
  admitDesktop,
  coordinationDir,
  directoryIdentity,
  readMacTicket,
  trialArg,
  type MacTicket
} from '#shared/updater/mac-update-ticket'

type LegacyTrial = {
  home: string
  writerPID: number
  plan: Pick<
    MacTicket['plan'],
    'target' | 'profile' | 'version' | 'nonce' | 'candidate' | 'newID' | 'oldID' | 'rootID'
  >
}

export type DesktopTrial = MacTicket | LegacyTrial

function readRecord(home: string, name: string): Record<string, unknown> {
  const path = join(coordinationDir(home), name)
  if (realpathSync(path) !== path) {
    throw new Error('Unsafe legacy update path')
  }
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  )
  try {
    const info = fstatSync(descriptor)
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o022 ||
      info.size > 65536
    ) {
      throw new Error('Unsafe legacy update record')
    }
    return JSON.parse(readFileSync(descriptor, 'utf8'))
  } finally {
    closeSync(descriptor)
  }
}

export function legacyTrialState(
  { home, writerPID, plan }: LegacyTrial,
  sent: boolean
): 'trial' | 'done' {
  const record = readRecord(home, 'nipcat-transaction.json')
  const { target, candidate, nonce, profile, version, oldID, newID, rootID } = plan
  if (
    readMacTicket(target, home) !== null ||
    record.pid !== writerPID ||
    record.nonce !== nonce ||
    record.target !== target ||
    record.profile !== profile ||
    record.version !== version ||
    record.candidate !== candidate ||
    record.oldID !== oldID ||
    record.newID !== newID ||
    directoryIdentity(target) !== newID
  ) {
    throw new Error('Lost legacy trial')
  }
  if (sent && record.state === 'verified') {
    return 'done'
  }
  if (record.state !== 'swapped' && record.state !== 'launched') {
    throw new Error('Inactive legacy trial')
  }
  if (!sent) {
    const lock = readRecord(home, 'install.lock')
    if (
      lock.pid !== writerPID ||
      lock.nonce !== nonce ||
      directoryIdentity(dirname(dirname(candidate))) !== rootID ||
      directoryIdentity(candidate) !== oldID
    ) {
      throw new Error('Lost legacy installer')
    }
    process.kill(writerPID, 0)
  }
  return 'trial'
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
  const { candidate, pid } = readRecord(home, 'nipcat-transaction.json')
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
  legacyTrialState(legacy, false)
  return legacy
}
