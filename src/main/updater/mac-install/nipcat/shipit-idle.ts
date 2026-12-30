import {
  isShipItRunningForBundleId,
  listProcessCommands
} from '#shared/desktop-distribution/macos/shipit-process-listing'

export async function assertShipItIdle(listProcesses = listProcessCommands): Promise<void> {
  const listing = await listProcesses()
  if (listing === null || isShipItRunningForBundleId(listing, 'com.stablyai.orca')) {
    throw new Error('ShipIt may be active')
  }
}
