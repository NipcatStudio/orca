import { spawnProcess } from '@orca/process-host'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, statfs, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import {
  isProcessAlive,
  macCoordinationRoot
} from '../../../../shared/remote-runtime/serve-supervisor/serve-bundle-coordination'
import {
  isShipItRunningForBundleId,
  listProcessCommands
} from '../../../../shared/desktop-distribution/macos/shipit-process-listing'
import { appBundle, cleanEnv, directoryID, probeMac } from './install-capability'
import type { Staged } from './stage-bundle'

const coordination = (home: string): string =>
  join(macCoordinationRoot(home), 'bundle-coordination')
const journal = (home: string): string => join(coordination(home), 'nipcat-transaction.json')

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
  if (!record || record.state === 'verified') {
    return false
  }
  if (record.state === 'rolled_back') {
    return record.target === target && record.version === version
  }
  return true
}

export async function acknowledgeDesktop(app: Electron.App, sidecar: boolean): Promise<void> {
  if (!sidecar) {
    await acknowledgeStartup(app.getVersion(), app.getPath('userData'))
  }
}

export async function acknowledgeStartup(
  version: string,
  profile: string,
  home = homedir(),
  executable = process.execPath,
  argv = process.argv
): Promise<void> {
  const record = await readJournal(home)
  if (!record || record.state === 'verified' || record.state === 'rolled_back') {
    return
  }
  const target = appBundle(executable)
  if (
    record.target !== target ||
    record.profile !== profile ||
    record.version !== version ||
    typeof record.candidate !== 'string' ||
    !['launched', 'swapped'].includes(String(record.state)) ||
    typeof record.nonce !== 'string' ||
    !argv.includes(`--nipcat-update=${record.nonce}`) ||
    record.newID !== (await directoryID(target)) ||
    typeof record.pid !== 'number' ||
    !isProcessAlive(record.pid)
  ) {
    console.warn(
      '[updater] Incomplete macOS install; retained both bundles for manual recovery. See nipcat-transaction.json.'
    )
    return
  }
  const root = dirname(dirname(record.candidate))
  if (
    !root.startsWith(join(dirname(target), '.nipcat-update-')) ||
    dirname(root) !== dirname(target) ||
    record.candidate !== join(root, 'payload/Orca.app') ||
    (await directoryID(record.candidate)) !== record.oldID
  ) {
    return
  }
  await writeFile(
    join(root, 'health.json'),
    JSON.stringify({ nonce: record.nonce, version, bundlePath: target }),
    { flag: 'wx', mode: 0o600 }
  )
}

export async function assertShipItIdle(home: string): Promise<string> {
  const dir = coordination(home)
  const shipIt = join(home, 'Library/Caches/com.stablyai.orca.ShipIt/ShipItState.plist')
  const missing = (error: NodeJS.ErrnoException): null => {
    if (error.code !== 'ENOENT') {
      throw error
    }
    return null
  }
  const owners = await readdir(join(dir, 'shipit-staging-owners')).catch(missing)
  if (
    (await lstat(join(dir, 'install.lock')).catch(missing)) ||
    (await lstat(shipIt).catch(missing)) ||
    owners?.some((pid) => /^[1-9]\d*$/.test(pid) && isProcessAlive(Number(pid)))
  ) {
    throw new Error('Another macOS update is staged or active')
  }
  const processes = await listProcessCommands()
  if (processes === null || isShipItRunningForBundleId(processes, 'com.stablyai.orca')) {
    throw new Error('ShipIt may be active')
  }
  return shipIt
}

export async function handoff(
  staged: Staged,
  current: string,
  profile: string,
  canCommit: () => boolean,
  options: { executable?: string; keychain?: string; keyConfigured?: boolean; home?: string } = {}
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
  const dir = coordination(home)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await directoryID(dir)
  const shipIt = await assertShipItIdle(home)
  const fs = await statfs(root)
  if (
    fs.bavail * fs.bsize < 256 * 1024 ** 2 ||
    (await lstat(root)).mode & 0o077 ||
    (await directoryID(candidate)) !== newID
  ) {
    throw new Error('Invalid staging directory or low disk space')
  }
  const helper = join(root, `installer-${randomUUID()}`)
  await copyFile(destination.helper, helper, constants.COPYFILE_EXCL)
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
        target,
        candidate,
        profile,
        version: manifest.version,
        nonce: randomUUID(),
        pid: process.pid,
        lock: join(dir, 'install.lock'),
        shipIt,
        parentID,
        oldID,
        newID,
        oldHash: signature.cdhash,
        newHash,
        fingerprint: signature.fingerprint
      })}\n`
    )
    await expectLine('READY')
    if (!canCommit()) {
      throw new Error('Update is no longer admitted')
    }
    child.stdin.end('COMMIT\n')
    await expectLine('COMMITTED')
  } finally {
    clearTimeout(timer)
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
    child.unref()
  }
}
