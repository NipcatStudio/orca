import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { macCoordinationRoot } from '../remote-runtime/serve-supervisor/serve-bundle-coordination'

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

export function readMacTicket(target: string, home = homedir()): MacTicket | null {
  const parentID = directoryIdentity(dirname(target))
  const path = join(coordinationDir(home), `nipcat-v2-${parentID}-${basename(target)}.json`)
  let info
  try {
    info = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw error
  }
  if (
    !info.isFile() ||
    info.size > 65536 ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o077 ||
    realpathSync(path) !== path
  ) {
    throw new Error('Unsafe update ticket')
  }
  const ticket: MacTicket = JSON.parse(readFileSync(path, 'utf8'))
  const { plan } = ticket
  if (
    plan.schema !== 2 ||
    plan.target !== target ||
    plan.parentID !== parentID ||
    !plan.txid ||
    !plan.nonce ||
    !Number.isSafeInteger(ticket.writerPID) ||
    ticket.writerPID <= 0 ||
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
