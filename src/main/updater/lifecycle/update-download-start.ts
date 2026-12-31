import { prestageBunAotRuntimeForUpdate } from '../../bun-runtime/bun-aot-runtime-lifecycle'
import { prepareElectronUpdaterProxySession } from './electron-updater-proxy-session'
import type { UpdateStatus } from '#shared/updater/update-status-types'
import { updaterCodedMessage } from '#shared/updater/updater-failure-copy'
import { isExternallyManagedLinuxInstall } from '../linux-package/linux-update-package-type'
import type { MacUpdateChannel } from '../mac-install/nipcat/channel'
import type { UpdateFeed } from '../releases/update-feed'
import { recordUpdaterLifecycle } from '../updater-lifecycle-diagnostics'
import type { AvailableUpdate } from './available-update'
import { recordDownloadOutcome, type ActiveDownload } from './update-download-attempt'
import { launchLinuxExternallyManagedCheck } from './update-download-mac-admission'
import type { UpdateStatusPublisher } from './update-status-publisher'

export function beginUpdateDownloadAttempt(
  deps: {
    updater: {
      feed: UpdateFeed
      available: AvailableUpdate
      status: UpdateStatusPublisher
      teamRules: { requiredStatusFields: () => Record<string, unknown> }
      macChannel: MacUpdateChannel
      quitTimeInstall: { isMacStagingDeferred: () => boolean }
    }
    prepareShipItStaging: () => Promise<unknown> | null
    beginMacDownload: () => void
    armStallTimer: (attempt: ActiveDownload) => void
    runAttempt: (attempt: ActiveDownload, localResign: boolean) => void
  },
  attempt: ActiveDownload,
  version: string,
  automatic: boolean,
  required: boolean
): void {
  const { feed, available, status, macChannel, teamRules, quitTimeInstall } = deps.updater
  available.beginDownload(version, automatic)
  const localResign =
    process.platform === 'darwin' &&
    macChannel.capability.kind === 'local-resign' &&
    feed.source === 'release' &&
    !feed.isPinnedBuild
  if (localResign) {
    feed.autoUpdater().autoInstallOnAppQuit = false
  }
  deps.beginMacDownload()
  const requiredFields = required ? teamRules.requiredStatusFields() : {}
  status.send({ state: 'downloading', percent: 0, version, ...requiredFields })
  deps.armStallTimer(attempt)
  const run = () => deps.runAttempt(attempt, localResign)
  const staging =
    localResign || quitTimeInstall.isMacStagingDeferred() ? null : deps.prepareShipItStaging()
  void (staging ? staging.then(run) : run())
}

export function buildMeteredGateCallbacks(
  updater: {
    available: AvailableUpdate
    status: UpdateStatusPublisher
    teamRules: { hold: (v: string) => boolean; requires: (v: string) => boolean }
    check: { launchPending: boolean }
  },
  version: string,
  hooks: {
    isDownloadBusy: () => boolean
    hasLinuxCheckPending: () => boolean
    canDownloadAutomatically: () => boolean
    revealOffer: () => void
    proceed: () => void
  }
) {
  const { available, status, teamRules, check } = updater
  const gen = available.offerGeneration
  return {
    isBlocked: () =>
      hooks.isDownloadBusy() ||
      hooks.hasLinuxCheckPending() ||
      check.launchPending ||
      available.offerGeneration !== gen ||
      available.version !== version ||
      status.current.state !== 'available' ||
      status.current.version !== version ||
      teamRules.hold(version),
    canDownloadAutomatically: hooks.canDownloadAutomatically,
    isRequired: () => teamRules.requires(version),
    revealOffer: hooks.revealOffer,
    onDeferred: () => recordDownloadOutcome(true, false, 'deferred', 'metered_network'),
    proceed: hooks.proceed
  }
}

export function startLinuxDownloadCheck(
  updater: {
    available: AvailableUpdate
    check: { launchPending: boolean }
    feed: UpdateFeed
    status: UpdateStatusPublisher
    teamRules: { hold: (v: string) => boolean }
  },
  hooks: {
    isDownloadBusy: (automatic: boolean) => boolean
    canDownloadAutomatically: (version: string) => boolean
    onAllowed: () => void
    onSettled: (offerGeneration: number) => void
  },
  version: string,
  automatic: boolean
): number {
  return launchLinuxExternallyManagedCheck(
    updater,
    {
      isExternallyManaged: isExternallyManagedLinuxInstall,
      isDownloadBusy: (a) => hooks.isDownloadBusy(a) || (a && updater.check.launchPending),
      canDownloadAutomatically: hooks.canDownloadAutomatically,
      recordBlocked: (v, a) => {
        recordUpdaterLifecycle('linux_package_externally_managed_download_blocked', { version: v })
        recordDownloadOutcome(a, false, 'deferred', 'externally_managed')
      },
      onAllowed: hooks.onAllowed,
      onSettled: hooks.onSettled,
      codedErrorMessage: () => updaterCodedMessage('linuxPackageExternallyManaged')
    },
    version,
    automatic
  )
}

export function isDownloadStatusFor(
  current: UpdateStatus,
  available: Pick<AvailableUpdate, 'isInstallable' | 'version'>
): string | null {
  if (current.state === 'available') {
    return current.version
  }
  return current.state === 'error' && available.isInstallable() ? available.version : null
}

export function resolveStartableDownload(
  current: UpdateStatus,
  available: Pick<AvailableUpdate, 'isInstallable' | 'version' | 'offerGeneration'>,
  checkingLinuxGeneration: number | null,
  hold: (version: string) => boolean,
  busy: boolean,
  automatic: boolean,
  exhausted: (version: string) => boolean
): string | null {
  if (busy || checkingLinuxGeneration === available.offerGeneration) {
    return null
  }
  const version = isDownloadStatusFor(current, available)
  if (!version || hold(version) || (automatic && exhausted(version))) {
    return null
  }
  return version
}

export async function runNativeUpdaterTransfer(
  deps: {
    getUpdater: () => { downloadUpdate: (token?: ActiveDownload['token']) => Promise<unknown> }
    isActive: () => boolean
    onActive: (attempt: ActiveDownload | null) => void
    onError: (err: unknown) => void
    onFinally: () => void
  },
  attempt: ActiveDownload
): Promise<void> {
  void prestageBunAotRuntimeForUpdate(attempt.version)
  try {
    prepareElectronUpdaterProxySession()
    const updater = deps.getUpdater()
    deps.onActive(attempt)
    await (attempt.token ? updater.downloadUpdate(attempt.token) : updater.downloadUpdate())
  } catch (err) {
    if (deps.isActive()) {
      deps.onError(err)
    }
  } finally {
    deps.onFinally()
  }
}
