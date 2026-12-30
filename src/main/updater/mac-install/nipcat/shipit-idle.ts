import { lstat, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { coordinationDir } from '#shared/updater/mac-update-ticket'
import {
  isShipItRunningForBundleId,
  listProcessCommands
} from '#shared/desktop-distribution/macos/shipit-process-listing'

async function entry(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false
    }
    throw error
  }
}

export async function assertShipItIdle(
  home: string,
  deps: { listProcesses?: () => Promise<string | null> } = {}
): Promise<string> {
  const dir = coordinationDir(home)
  const owners = join(dir, 'shipit-staging-owners')
  const cache = join(home, 'Library/Caches/com.stablyai.orca.ShipIt')
  const plist = join(cache, 'ShipItState.plist')
  for (const path of [dir, owners, cache]) {
    if (
      (await entry(path)) &&
      (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path)
    ) {
      throw new Error('Another macOS update may be active')
    }
  }
  if (
    (await entry(join(dir, 'install.lock'))) ||
    ((await entry(owners)) && (await readdir(owners)).length) ||
    (await entry(plist))
  ) {
    throw new Error('Another macOS update may be active')
  }
  const listing = await (deps.listProcesses ?? listProcessCommands)()
  if (listing === null || isShipItRunningForBundleId(listing, 'com.stablyai.orca')) {
    throw new Error('ShipIt may be active')
  }
  return plist
}
