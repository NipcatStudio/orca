import { app, shell } from 'electron'
import type { ChangelogData, UpdateStatus } from '../../../shared/updater/update-status-types'
import type { UpdaterCodedMessage } from '../../../shared/updater/updater-failure-copy'
import { resolveUnsignedMacReleaseDownloadUrl } from '../mac-install/macos-squirrel-signature'
import type { MacUpdateChannel } from '../mac-install/nipcat/channel'
import type { UpdateFeed } from '../releases/update-feed'
import type { AvailableUpdate } from './available-update'
import type { UpdateStatusPublisher } from './update-status-publisher'
import type { UpdaterSettings } from './updater-settings'
import {
  evaluateDownloadingProgress,
  recordDownloadOutcome,
  type ActiveDownload
} from './update-download-attempt'
import { MAX_AUTO_DOWNLOAD_ATTEMPTS } from './updater-state'

export function macUpdateReasonFor(updater: {
  feed: UpdateFeed
  settings: Pick<UpdaterSettings, 'installMode'>
  available: AvailableUpdate
  macChannel: MacUpdateChannel
}) {
  const { feed, settings, available, macChannel } = updater
  return macChannel.reason(
    feed.source,
    settings.installMode,
    app.getVersion(),
    available.version,
    feed.isPinnedBuild
  )
}

export function admitMacUpdateDownload(
  updater: {
    feed: UpdateFeed
    settings: Pick<UpdaterSettings, 'installMode'>
    available: AvailableUpdate
    status: UpdateStatusPublisher
    macChannel: MacUpdateChannel
  },
  refreshMacCapability: () => Promise<void>,
  version: string,
  silent: boolean,
  probed: boolean,
  retry: () => void
): boolean {
  if (process.platform !== 'darwin') {
    return true
  }
  const { feed, available, status, macChannel } = updater
  if (!probed && macChannel.capability.kind !== 'native') {
    available.beginDownload(version, false)
    const offer = status.current
    void refreshMacCapability().then(() => {
      available.endDownload()
      if (status.current === offer && available.version === version) {
        retry()
      }
    })
    return false
  }
  const reason = macUpdateReasonFor(updater)
  if (reason === 'available') {
    return true
  }
  if (silent) {
    return false
  }
  if (feed.source === 'local') {
    status.sendLocalBuildError(
      'Automatic installation of local builds is unavailable for this macOS build.',
      true
    )
    return false
  }
  if (
    reason === 'mac-keychain' ||
    reason === 'mac-recovery' ||
    feed.source !== 'release' ||
    feed.isPinnedBuild
  ) {
    const message =
      reason === 'mac-keychain'
        ? 'Unlock your login keychain and allow codesign (including apple-tool: partition access via security set-key-partition-list) to use the current signing key, or download manually.'
        : reason === 'mac-recovery'
          ? 'A previous macOS update needs recovery before automatic updates can resume. Download manually or check bundle-coordination/nipcat-v2-*.json.'
          : 'Automatic installation is unavailable for this build. Download manually.'
    if (feed.isPinnedBuild) {
      available.clear()
      feed.restoreRelease()
    }
    status.sendError(message, true)
    return false
  }
  available.beginDownload(version, false)
  void resolveUnsignedMacReleaseDownloadUrl(version)
    .then((url) => shell.openExternal(url))
    .catch(() => status.sendError('Could not open the manual download.', true))
    .finally(() => {
      available.endDownload()
      if (status.current.state === 'available') {
        status.send({ ...status.current }, { force: true })
      }
    })
  return false
}

export function applyDownloadAttemptFailure(
  deps: {
    available: AvailableUpdate
    feed: UpdateFeed
    schedule: { scheduleIn: (delayMs: number) => void }
    status: UpdateStatusPublisher
    teamRules: { allows: (v: string) => boolean; requires: (v: string) => boolean }
    failedAutomaticAttempt: { version: string; count: number } | null
    offeredChangelog: { version: string; changelog: ChangelogData | null } | null
    canDownloadAutomatically: (version: string) => boolean
    retryIntervalMs: number
  },
  attempt: ActiveDownload,
  reason: 'download_stalled' | 'download_error' | 'signature_check_blocked',
  message?: string,
  sourceError?: unknown
): { version: string; count: number } | null {
  const { available, feed, schedule, status, teamRules } = deps
  if (available.version !== attempt.version || !teamRules.allows(attempt.version)) {
    available.endDownload()
    return deps.failedAutomaticAttempt
  }
  if (attempt.automatic && !attempt.required) {
    const prior =
      deps.failedAutomaticAttempt?.version === attempt.version
        ? deps.failedAutomaticAttempt.count
        : 0
    const nextFailed = { version: attempt.version, count: prior + 1 }
    recordDownloadOutcome(true, false, 'failed', reason)
    const suppressOffer =
      nextFailed.count < MAX_AUTO_DOWNLOAD_ATTEMPTS &&
      deps.canDownloadAutomatically(attempt.version)
    available.clearAutomaticDownload()
    available.endDownload()
    const changelog =
      deps.offeredChangelog?.version === attempt.version ? deps.offeredChangelog.changelog : null
    status.send({
      state: 'available',
      version: attempt.version,
      changelog,
      ...(suppressOffer ? { automaticDownload: true } : {})
    })
    return nextFailed
  }
  available.endDownload()
  const resolvedMessage =
    message ??
    (reason === 'download_stalled'
      ? 'Update download timed out. Try again in a few minutes.'
      : 'Unknown error')
  if (attempt.localBuild) {
    status.sendLocalBuildError(resolvedMessage)
    return deps.failedAutomaticAttempt
  }
  recordDownloadOutcome(false, attempt.required, 'failed', reason)
  status.sendError(resolvedMessage, undefined, sourceError)
  if (attempt.pinnedBuild) {
    feed.restoreRelease()
  }
  if (teamRules.requires(attempt.version)) {
    schedule.scheduleIn(deps.retryIntervalMs)
  }
  return deps.failedAutomaticAttempt
}

export async function runMacLocalResignDownload(
  deps: {
    macChannel: MacUpdateChannel
    feed: UpdateFeed
    available: AvailableUpdate
    isActive: () => boolean
    publishProgress: (status: UpdateStatus) => void
    onError: (err: unknown) => void
  },
  version: string
): Promise<void> {
  try {
    const ready = await deps.macChannel.download(app.getVersion(), version, (percent) =>
      deps.publishProgress({ state: 'downloading', version, percent })
    )
    if (
      ready &&
      deps.isActive() &&
      deps.available.version === version &&
      deps.feed.source === 'release'
    ) {
      deps.publishProgress({
        state: 'downloaded',
        version,
        ...(deps.available.releaseUrl ? { releaseUrl: deps.available.releaseUrl } : {})
      })
    }
  } catch (err) {
    if (deps.isActive()) {
      deps.onError(err)
    }
  }
}

export function launchLinuxExternallyManagedCheck(
  updater: {
    available: AvailableUpdate
    feed: UpdateFeed
    status: UpdateStatusPublisher
    teamRules: { hold: (version: string) => boolean }
  },
  deps: {
    isExternallyManaged: (input: { version: string; isRoutineRelease: boolean }) => Promise<boolean>
    isDownloadBusy: (automatic: boolean) => boolean
    canDownloadAutomatically: (version: string) => boolean
    recordBlocked: (version: string, automatic: boolean) => void
    onAllowed: () => void
    onSettled: (offerGeneration: number) => void
    codedErrorMessage: () => UpdaterCodedMessage
  },
  version: string,
  automatic: boolean
): number {
  const { available, feed, status, teamRules } = updater
  const offerGeneration = available.offerGeneration
  const isRoutineRelease = available.isRoutineOffer
  void deps
    .isExternallyManaged({ version, isRoutineRelease })
    .catch(() => false)
    .then((externallyManaged) => {
      deps.onSettled(offerGeneration)
      const stillSameOffer =
        available.offerGeneration === offerGeneration &&
        ((status.current.state === 'available' && status.current.version === version) ||
          (status.current.state === 'error' &&
            available.isInstallable() &&
            available.version === version))
      if (
        deps.isDownloadBusy(automatic) ||
        !stillSameOffer ||
        teamRules.hold(version) ||
        (automatic && !deps.canDownloadAutomatically(version))
      ) {
        return
      }
      if (externallyManaged) {
        deps.recordBlocked(version, automatic)
        available.clear()
        feed.restoreRelease()
        status.send({
          state: 'error',
          ...deps.codedErrorMessage(),
          version,
          retryable: false
        })
        return
      }
      deps.onAllowed()
    })
  return offerGeneration
}

export function settleMacProbeOutcome(
  reason: string,
  startAutomaticDownload: () => void,
  revealSuppressedOffer: () => void
): void {
  if (reason === 'available') {
    startAutomaticDownload()
  } else {
    revealSuppressedOffer()
  }
}

export function macProbeWaitCallback(
  refreshMacCapability: () => Promise<void>,
  getReason: () => string,
  startAutomaticDownload: () => void,
  revealSuppressedOffer: () => void
): () => void {
  return () => {
    void refreshMacCapability().then(() =>
      settleMacProbeOutcome(getReason(), startAutomaticDownload, revealSuppressedOffer)
    )
  }
}

export function buildUpdateOfferDeps(
  updater: {
    settings: Pick<UpdaterSettings, 'isAutomaticDownloadAndInstallEnabled' | 'installMode'>
    feed: UpdateFeed
    available: AvailableUpdate
    check: { queuedUserCheck: unknown }
    status: UpdateStatusPublisher
    teamRules: {
      hold: (version: string) => boolean
      requires: (version: string) => boolean
      requiredStatusFields: () => Record<string, unknown>
    }
    quitTimeInstall: { applyToOffer: (required: boolean) => void; isSupported: boolean }
    macChannel: MacUpdateChannel
  },
  state: {
    failedAutomaticAttempt: { version: string; count: number } | null
    offeredChangelog: { version: string; changelog: ChangelogData | null } | null
    canDownloadAutomatically: (version: string) => boolean
    exhaustedAutomatic: (version: string) => boolean
    syncOffer?: (version: string) => void
    wasMeteredDeferred?: (version: string) => boolean
    isMeteredDeferred?: (version: string) => boolean
    refreshMacCapability: () => Promise<void>
    startRequiredDownload: () => void
    startAutomaticDownload: () => void
    revealSuppressedOffer: () => void
  }
) {
  return {
    ...updater,
    failedAutomaticAttempt: state.failedAutomaticAttempt,
    offeredChangelog: state.offeredChangelog,
    syncOffer: state.syncOffer,
    wasMeteredDeferred: state.wasMeteredDeferred,
    canDownloadAutomatically: state.canDownloadAutomatically,
    canWaitForMacProbe: (version: string) =>
      process.platform === 'darwin' &&
      macUpdateReasonFor(updater) === 'mac-probing' &&
      !state.isMeteredDeferred?.(version) &&
      isEligibleAutomaticDownload(updater, version, state.exhaustedAutomatic(version)),
    startRequiredDownload: state.startRequiredDownload,
    startAutomaticDownload: state.startAutomaticDownload,
    waitForMacProbe: macProbeWaitCallback(
      state.refreshMacCapability,
      () => macUpdateReasonFor(updater),
      state.startAutomaticDownload,
      state.revealSuppressedOffer
    )
  }
}

export function isEligibleAutomaticDownload(
  updater: {
    settings: Pick<UpdaterSettings, 'isAutomaticDownloadAndInstallEnabled'>
    feed: UpdateFeed
    available: AvailableUpdate
    quitTimeInstall: { isSupported: boolean }
  },
  version: string,
  exhausted: boolean
): boolean {
  const { settings, feed, available, quitTimeInstall } = updater
  return (
    app.isPackaged &&
    settings.isAutomaticDownloadAndInstallEnabled() &&
    quitTimeInstall.isSupported &&
    available.isAutomaticOffer(version) &&
    !exhausted &&
    feed.isRoutine
  )
}

export function publishUpdateOffer(
  deps: {
    available: AvailableUpdate
    check: { queuedUserCheck: unknown }
    status: UpdateStatusPublisher
    teamRules: {
      hold: (version: string) => boolean
      requires: (version: string) => boolean
      requiredStatusFields: () => Record<string, unknown>
    }
    quitTimeInstall: { applyToOffer: (required: boolean) => void }
    failedAutomaticAttempt: { version: string; count: number } | null
    offeredChangelog: { version: string; changelog: ChangelogData | null } | null
    syncOffer?: (version: string) => void
    wasMeteredDeferred?: (version: string) => boolean
    canDownloadAutomatically: (version: string) => boolean
    canWaitForMacProbe: (version: string) => boolean
    startRequiredDownload: () => void
    startAutomaticDownload: () => void
    waitForMacProbe: () => void
  },
  offer: UpdateStatus,
  { eligible, backgroundCheck }: { eligible: boolean; backgroundCheck: boolean }
): {
  failedAutomaticAttempt: { version: string; count: number } | null
  offeredChangelog: { version: string; changelog: ChangelogData | null } | null
} {
  let failedAutomaticAttempt = deps.failedAutomaticAttempt
  let offeredChangelog = deps.offeredChangelog
  const { available, check, status, teamRules, quitTimeInstall } = deps
  let required = false
  if (offer.state === 'available') {
    if (failedAutomaticAttempt && failedAutomaticAttempt.version !== offer.version) {
      failedAutomaticAttempt = null
    }
    deps.syncOffer?.(offer.version)
    if (teamRules.hold(offer.version)) {
      return { failedAutomaticAttempt, offeredChangelog }
    }
    required = teamRules.requires(offer.version)
    offeredChangelog = { version: offer.version, changelog: offer.changelog }
    quitTimeInstall.applyToOffer(required)
  }
  available.setAutomaticOffer(
    eligible && backgroundCheck && offer.state === 'available' && !offer.externallyManaged
      ? offer.version
      : null
  )
  const eligibleAutoOffer =
    backgroundCheck &&
    check.queuedUserCheck === null &&
    offer.state === 'available' &&
    !offer.externallyManaged
  const autoDownload = eligibleAutoOffer && deps.canDownloadAutomatically(offer.version)
  const awaitMacProbe = eligibleAutoOffer && !autoDownload && deps.canWaitForMacProbe(offer.version)
  const meteredDeferred =
    offer.state === 'available' && (deps.wasMeteredDeferred?.(offer.version) ?? false)
  status.send(
    required
      ? { ...offer, ...teamRules.requiredStatusFields() }
      : (autoDownload || awaitMacProbe) && !meteredDeferred
        ? { ...offer, automaticDownload: true }
        : offer
  )
  if (required && offer.state === 'available' && !offer.externallyManaged) {
    deps.startRequiredDownload()
  } else if (autoDownload) {
    deps.startAutomaticDownload()
  } else if (awaitMacProbe) {
    deps.waitForMacProbe()
  }
  return { failedAutomaticAttempt, offeredChangelog }
}

export function acceptDownloadingUpdateProgress(
  attempt: ActiveDownload | null,
  download: Extract<UpdateStatus, { state: 'downloading' }>,
  macStagingActive: boolean,
  transferred: number | undefined,
  clearStallTimer: (attempt: ActiveDownload) => void,
  armStallTimer: (attempt: ActiveDownload) => void
): boolean {
  const action = evaluateDownloadingProgress(attempt, download, macStagingActive, transferred)
  if (action === 'reject') {
    return false
  }
  if (action === 'clear-timer' && attempt) {
    clearStallTimer(attempt)
  } else if (action === 'arm-timer' && attempt) {
    armStallTimer(attempt)
  }
  return true
}

export function revealSuppressedUpdateOffer(updater: {
  available: AvailableUpdate
  status: UpdateStatusPublisher
}): void {
  const { available, status } = updater
  if (status.current.state !== 'available' || !status.current.automaticDownload) {
    return
  }
  const { automaticDownload: _, ...manualOffer } = status.current
  available.clearAutomaticDownload()
  status.send(manualOffer)
}
