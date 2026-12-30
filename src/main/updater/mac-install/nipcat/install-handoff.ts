import { spawnProcess } from '@orca/process-host'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, statfs, realpath, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import {
  coordinationDir,
  loadMacTicket
} from '#shared/remote-runtime/serve-supervisor/mac-update-ticket'
import { command, cleanEnv, directoryID, probeMac } from './install-capability'
import { assertShipItIdle } from './shipit-idle'
import type { Staged } from './stage-bundle'

export { assertShipItIdle }

export class MacCommitUncertainError extends Error {
  constructor(
    message = 'macOS installer did not confirm commit. Refresh update status or restart Orca before retrying.'
  ) {
    super(message)
    this.name = 'MacCommitUncertainError'
  }
}

const journal = (home: string): string => join(coordinationDir(home), 'nipcat-transaction.json')

async function readJournal(home: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(journal(home), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw error
  }
}

export async function recoveryRequired(
  target: string,
  version: string,
  home = homedir()
): Promise<boolean> {
  const record = await readJournal(home)
  if (
    record &&
    !['verified', 'failed_before_swap'].includes(String(record.state)) &&
    (record.state !== 'rolled_back' || (record.target === target && record.version === version))
  ) {
    return true
  }
  const ticket = await loadMacTicket(target, home)
  if (!ticket || (ticket.state === 'done' && !ticket.cleanupPending)) {
    return false
  }
  let state: string = ticket.state
  if (state !== 'rolled_back' && state !== 'manual' && home === homedir()) {
    state = await command(
      join(target, 'Contents/MacOS/orca-mac-update'),
      ['recover', target, ticket.plan.txid],
      120000
    )
  }
  if (state === 'done') {
    return (await loadMacTicket(target, home))?.cleanupPending !== false
  }
  return state !== 'rolled_back' || ticket.plan.version === version
}

export async function handoff(
  staged: Staged,
  current: string,
  profile: string,
  canCommit: () => boolean,
  options: {
    executable?: string
    keychain?: string
    keyConfigured?: boolean
    home?: string
    onCommitSent?: () => void
  } = {}
): Promise<void> {
  const { destination, root, candidate, newHash, newID, manifest } = staged
  const { target, oldID, parentID, signature } = destination
  const home = options.home ?? homedir()
  const capability = await probeMac(true, current, options)
  if (
    capability.kind !== 'local-resign' ||
    capability.destination.oldID !== oldID ||
    capability.destination.parentID !== parentID ||
    capability.destination.signature.cdhash !== signature.cdhash ||
    capability.destination.signature.fingerprint !== signature.fingerprint
  ) {
    throw new Error('Application or signing key changed. Unlock the keychain and retry.')
  }
  if (await recoveryRequired(target, manifest.version, home)) {
    throw new Error('Previous macOS update needs manual recovery')
  }
  const dir = coordinationDir(home)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await directoryID(dir)
  await assertShipItIdle()
  const fs = await statfs(root)
  if (
    fs.bavail * fs.bsize < 256 * 1024 ** 2 ||
    (await lstat(root)).mode & 0o077 ||
    (await directoryID(root)) !== staged.rootID ||
    (await directoryID(candidate)) !== newID
  ) {
    throw new Error('Invalid staging directory or low disk space')
  }
  const txid = randomUUID()
  const canonicalProfile = await realpath(profile)
  const payloadID = await directoryID(dirname(candidate))
  await withInstallerCopy(staged, txid, async (helper, markCommitted) => {
    const child = spawnProcess({
      program: helper,
      args: ['install'],
      env: cleanEnv,
      detached: true,
      cwd: '/',
      stdio: 'pipe'
    })
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let timer: ReturnType<typeof setTimeout> | undefined
    const failed = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('macOS installer timed out')), 120000)
      child.once('error', reject)
      child.stdin.on('error', reject)
      child.stderr.resume()
    })
    const expectLine = async (expected: string): Promise<void> => {
      const result = await Promise.race([lines.next(), failed])
      if (result.value !== expected) {
        throw new Error(
          'macOS updater rejected install; check signing identity and other installations'
        )
      }
    }
    try {
      child.stdin.write(
        `${JSON.stringify({
          schema: 2,
          txid,
          rootID: staged.rootID,
          payloadID,
          target,
          candidate,
          profile: canonicalProfile,
          version: manifest.version,
          nonce: randomUUID(),
          pid: process.pid,
          parentID,
          oldID,
          newID,
          oldHash: signature.cdhash,
          newHash,
          fingerprint: signature.fingerprint
        })}\n`
      )
      await expectLine(`READY ${txid}`)
      if (!canCommit()) {
        throw new Error('Update is no longer admitted')
      }
      if (child.stdin.destroyed || !child.stdin.writable) {
        throw new Error('macOS installer disconnected before commit')
      }
      markCommitted()
      try {
        child.stdin.end(`COMMIT ${txid}\n`)
        options.onCommitSent?.()
        await expectLine(`ACCEPTED ${txid}`)
      } catch {
        const state = await command(helper, ['query', target, txid], 5000).catch(() => null)
        if (state === 'swap_intent' && child.exitCode === null && child.signalCode === null) {
          return
        }
        throw new MacCommitUncertainError()
      }
    } finally {
      clearTimeout(timer)
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
    }
  })
}

export async function withInstallerCopy(
  staged: Pick<Staged, 'root' | 'rootID' | 'destination'>,
  txid: string,
  install: (helper: string, markCommitted: () => void) => Promise<void>
): Promise<void> {
  const helper = join(staged.root, `installer-${txid}`)
  await copyFile(staged.destination.helper, helper, constants.COPYFILE_EXCL)
  let commitSent = false
  try {
    await install(helper, () => {
      commitSent = true
    })
  } finally {
    if (!commitSent && (await directoryID(staged.root).catch(() => null)) === staged.rootID) {
      await unlink(helper).catch(() => undefined)
    }
  }
}
