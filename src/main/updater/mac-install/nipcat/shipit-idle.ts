import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, realpath, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  isProcessAlive,
  macCoordinationRoot
} from '../../../../shared/remote-runtime/serve-supervisor/serve-bundle-coordination'
import {
  isShipItRunningForBundleId,
  listProcessCommands
} from '../../../../shared/desktop-distribution/macos/shipit-process-listing'
import { command } from './install-capability'

export const coordinationDir = (home: string): string =>
  join(macCoordinationRoot(home), 'bundle-coordination')

const ignoreMissing = (error: unknown): null => {
  if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
    return null
  }
  throw error
}

async function isLockHolderAlive(
  lockPath: string,
  alive: (pid: number) => boolean = isProcessAlive
): Promise<boolean> {
  let holder: unknown = null
  try {
    holder = JSON.parse(await readFile(lockPath, 'utf8'))
  } catch {
    // Unreadable or half-written: cannot prove holder is alive, treat as stale.
    return false
  }
  if (typeof holder !== 'object' || holder === null || !('pid' in holder)) {
    return false
  }
  const holderPid = Number((holder as { pid: unknown }).pid)
  if (!Number.isSafeInteger(holderPid) || holderPid <= 0 || !alive(holderPid)) {
    return false
  }
  const startedAt =
    'startedAt' in holder ? Number((holder as { startedAt: unknown }).startedAt) : Number.NaN
  if (process.platform === 'darwin' && Number.isFinite(startedAt) && startedAt > 0) {
    try {
      const lstart = await command('/bin/ps', ['-p', String(holderPid), '-o', 'lstart='], 5000)
      const parsedMs = Date.parse(lstart)
      if (Number.isFinite(parsedMs)) {
        const expectedSec = Math.floor(startedAt / 1_000_000)
        const actualSec = Math.floor(parsedMs / 1000)
        if (Math.abs(expectedSec - actualSec) > 5) {
          return false
        }
      }
    } catch {
      return alive(holderPid)
    }
  }
  return true
}

async function inspectStagingOwners(
  ownersDir: string,
  alive: (pid: number) => boolean
): Promise<{ deadNames: string[] }> {
  const dirStat = await lstat(ownersDir).catch(ignoreMissing)
  if (!dirStat) {
    return { deadNames: [] }
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error('Another macOS update is staged or active')
  }
  const entries = await readdir(ownersDir)
  const deadNames: string[] = []
  for (const name of entries) {
    if (!/^[1-9]\d*$/.test(name)) {
      continue
    }
    if (alive(Number(name))) {
      throw new Error('Another macOS update is staged or active')
    }
    deadNames.push(name)
  }
  return { deadNames }
}

async function reclaimStaleLockIfDead(
  lockPath: string,
  alive: (pid: number) => boolean
): Promise<boolean> {
  const lockStat = await lstat(lockPath).catch(ignoreMissing)
  if (!lockStat) {
    return true
  }
  if (lockStat.isSymbolicLink() || !lockStat.isFile()) {
    return false
  }
  if (await isLockHolderAlive(lockPath, alive)) {
    return false
  }
  const recheck = await lstat(lockPath).catch(ignoreMissing)
  if (
    recheck &&
    !recheck.isSymbolicLink() &&
    recheck.dev === lockStat.dev &&
    recheck.ino === lockStat.ino &&
    !(await isLockHolderAlive(lockPath, alive))
  ) {
    await unlink(lockPath).catch(() => undefined)
    return true
  }
  return recheck === null
}

async function acquireShortInstallLock(
  dir: string,
  lockPath: string,
  alive: (pid: number) => boolean
): Promise<() => Promise<void>> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const nonce = randomUUID()
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(
        lockPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600
      )
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, nonce }))
      } finally {
        await handle.close()
      }
      return async () => {
        try {
          const parsed: unknown = JSON.parse(await readFile(lockPath, 'utf8'))
          if (
            typeof parsed === 'object' &&
            parsed !== null &&
            'pid' in parsed &&
            'nonce' in parsed &&
            parsed.pid === process.pid &&
            parsed.nonce === nonce
          ) {
            await unlink(lockPath).catch(() => undefined)
          }
        } catch {
          // Lock already removed or unreadable.
        }
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
        throw error
      }
      if (!(await reclaimStaleLockIfDead(lockPath, alive))) {
        throw new Error('Another macOS update is staged or active')
      }
    }
  }
  throw new Error('Another macOS update is staged or active')
}

async function verifyExpectedRealDir(
  dirPath: string,
  expectedRealPath: string
): Promise<string | null> {
  const dirStat = await lstat(dirPath).catch(ignoreMissing)
  if (!dirStat) {
    return null
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error('Another macOS update is staged or active')
  }
  const realDir = await realpath(dirPath)
  if (realDir !== expectedRealPath) {
    throw new Error('Another macOS update is staged or active')
  }
  return realDir
}

async function safeUnlinkRegularFile(path: string): Promise<void> {
  const stat = await lstat(path).catch(ignoreMissing)
  if (!stat) {
    return
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Another macOS update is staged or active')
  }
  await unlink(path).catch(ignoreMissing)
}

export async function assertShipItIdle(
  home: string,
  deps: {
    isProcessAlive?: (pid: number) => boolean
    listProcesses?: () => Promise<string | null>
  } = {}
): Promise<string> {
  const alive = deps.isProcessAlive ?? isProcessAlive
  const listProcesses = deps.listProcesses ?? listProcessCommands
  const dir = coordinationDir(home)
  const lockPath = join(dir, 'install.lock')
  const ownersDir = join(dir, 'shipit-staging-owners')
  const shipItCacheDir = join(home, 'Library/Caches/com.stablyai.orca.ShipIt')
  const shipIt = join(shipItCacheDir, 'ShipItState.plist')

  const assertNoRunningShipIt = async (): Promise<void> => {
    const processes = await listProcesses()
    if (processes === null || isShipItRunningForBundleId(processes, 'com.stablyai.orca')) {
      throw new Error('ShipIt may be active')
    }
  }

  if (!(await reclaimStaleLockIfDead(lockPath, alive))) {
    throw new Error('Another macOS update is staged or active')
  }
  const { deadNames } = await inspectStagingOwners(ownersDir, alive)
  await assertNoRunningShipIt()

  const cacheStat = await lstat(shipItCacheDir).catch(ignoreMissing)
  if (cacheStat && (cacheStat.isSymbolicLink() || !cacheStat.isDirectory())) {
    throw new Error('Another macOS update is staged or active')
  }
  const shipItStat = cacheStat ? await lstat(shipIt).catch(ignoreMissing) : null
  if (shipItStat && (shipItStat.isSymbolicLink() || !shipItStat.isFile())) {
    throw new Error('Another macOS update is staged or active')
  }

  // Reclaim stale ShipItState.plist and dead staging-owner markers under install.lock only when idle.
  if (shipItStat || deadNames.length > 0) {
    const realHome = await realpath(home)
    const releaseLock = await acquireShortInstallLock(dir, lockPath, alive)
    try {
      const rechecked = await inspectStagingOwners(ownersDir, alive)
      await assertNoRunningShipIt()
      if (shipItStat) {
        const realCacheDir = await verifyExpectedRealDir(
          shipItCacheDir,
          join(realHome, 'Library', 'Caches', 'com.stablyai.orca.ShipIt')
        )
        if (realCacheDir) {
          await safeUnlinkRegularFile(join(realCacheDir, 'ShipItState.plist'))
        }
      }
      if (rechecked.deadNames.length > 0) {
        const realOwnersDir = await verifyExpectedRealDir(
          ownersDir,
          join(coordinationDir(realHome), 'shipit-staging-owners')
        )
        if (realOwnersDir) {
          for (const name of rechecked.deadNames) {
            await safeUnlinkRegularFile(join(realOwnersDir, name))
          }
        }
      }
    } finally {
      await releaseLock()
    }
  }

  if (await lstat(shipIt).catch(ignoreMissing)) {
    throw new Error('Another macOS update is staged or active')
  }
  return shipIt
}
