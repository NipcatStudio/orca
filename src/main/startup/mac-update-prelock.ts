import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { isFileMissing } from '#shared/errors/errno-code'
import { isProcessAlive } from '#shared/remote-runtime/serve-supervisor/serve-bundle-coordination'
import {
  blocksDesktop,
  parseMacTicket,
  recordBuffer,
  recordFlags,
  ticketPath,
  trialArg,
  type MacTicket
} from '#shared/remote-runtime/serve-supervisor/mac-update-ticket'

export function directoryIdentity(path: string): string {
  const info = lstatSync(path, { bigint: true })
  if (!info.isDirectory() || realpathSync(path) !== path) {
    throw new Error('Unsafe transaction path')
  }
  return `${info.dev}:${info.ino}`
}

export function readLaunchRecord(path: string, legacy: boolean): string {
  if (realpathSync(path) !== path) {
    throw new Error('Unsafe update record path')
  }
  const descriptor = openSync(path, recordFlags)
  try {
    const buffer = recordBuffer(fstatSync(descriptor), legacy)
    const bytesRead = readSync(descriptor, buffer, 0, buffer.length, 0)
    if (bytesRead !== buffer.length - 1) {
      throw new Error('Changed update record')
    }
    return buffer.toString('utf8', 0, bytesRead)
  } finally {
    closeSync(descriptor)
  }
}

export function readMacTicket(bundle: string, home = homedir()): MacTicket | null {
  try {
    const target = realpathSync(bundle)
    const parentID = directoryIdentity(dirname(target))
    const data = readLaunchRecord(ticketPath(home, target, parentID), false)
    return parseMacTicket(data, target, parentID)
  } catch (error) {
    if (isFileMissing(error)) {
      return null
    }
    throw error
  }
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
