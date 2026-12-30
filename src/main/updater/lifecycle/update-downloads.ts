import { app } from 'electron'
import { prestageBunAotRuntimeForUpdate } from '../../bun-runtime/bun-aot-runtime-lifecycle'
import type {
  ChangelogData,
  UpdateCheckOptions,
  UpdateStatus
} from '../../../shared/updater/update-status-types'
import { updaterCodedMessage } from '../../../shared/updater/updater-failure-copy'
import type { UpdateCheckRun } from '../checks/update-check-run'
import type { UpdateCheckSchedule } from '../checks/update-check-schedule'
import type { InstallHandoff } from '../install/install-handoff'
import type { InstallPreparation } from '../install/install-preparation'
import type { InstallRequests } from '../install/install-requests'
import type { MacStagingWatch } from '../install/mac-staging-watch'
import type { QuitTimeInstall } from '../install/quit-time-install'
import type { RequiredTeamRestart } from '../install/required-team-restart'
import { isExternallyManagedLinuxInstall } from '../linux-package/linux-update-package-type'
import { prepareThisProcessShipItStaging } from '../mac-install/shipit-leftover-recovery'
import { beginMacUpdateDownload } from '../mac-install/updater-mac-install'
import type { MacUpdateChannel } from '../mac-install/nipcat/channel'
import {
  acceptDownloadingUpdateProgress,
  admitMacUpdateDownload,
  applyDownloadAttemptFailure,
  buildUpdateOfferDeps,
  isEligibleAutomaticDownload,
  launchLinuxExternallyManagedCheck,
  macUpdateReasonFor,
  publishUpdateOffer,
  revealSuppressedUpdateOffer,
  runMacLocalResignDownload
} from './update-download-mac-admission'
import type { UpdateFeed } from '../releases/update-feed'
import { isPerfPrereleaseTag } from '../releases/updater-prerelease-feed'
import { recordUpdaterLifecycle } from '../updater-lifecycle-diagnostics'
import type { AvailableUpdate } from './available-update'
import { prepareElectronUpdaterProxySession } from './electron-updater-proxy-session'
import type { TeamUpdateRules } from './team-update-rules'
import type { UpdateStatusPublisher } from './update-status-publisher'
import type { UpdaterSettings } from './updater-settings'
import {
  classifyDownloadError,
  createActiveDownload,
  recordDownloadOutcome,
  type ActiveDownload
} from './update-download-attempt'
import {
  AUTO_DOWNLOAD_STALL_TIMEOUT_MS,
  AUTO_UPDATE_RETRY_INTERVAL_MS,
  MAX_AUTO_DOWNLOAD_ATTEMPTS
} from './updater-state'

/** Offers a found update, downloads it, and passes a finished download on to be installed. */
export class UpdateDownloads {
  private checkingLinuxInstallabilityGeneration: number | null = null
  private nextAttemptId = 0
  private failedAutomaticAttempt: { version: string; count: number } | null = null
  private offeredChangelog: { version: string; changelog: ChangelogData | null } | null = null
  private activeDownload: ActiveDownload | null = null
  private activeNativeDownload: ActiveDownload | null = null
  private pendingRetry: ActiveDownload | null = null
  constructor(
    private readonly updater: {
      settings: Pick<UpdaterSettings, 'isAutomaticDownloadAndInstallEnabled' | 'installMode'>
      feed: UpdateFeed
      available: AvailableUpdate
      check: Pick<UpdateCheckRun, 'launchPending' | 'queuedUserCheck'>
      status: UpdateStatusPublisher
      schedule: Pick<UpdateCheckSchedule, 'scheduleIn'>
      teamRules: TeamUpdateRules
      quitTimeInstall: QuitTimeInstall
      requiredRestart: Pick<RequiredTeamRestart, 'publishDownload'>
      macStaging: Pick<MacStagingWatch, 'finish' | 'version'>
      handoff: Pick<InstallHandoff, 'isAdmitted' | 'isRequested'>
      preparation: Pick<InstallPreparation, 'deferUnsupervisedServe'>
      installs: Pick<InstallRequests, 'request'>
      recheck: (options?: UpdateCheckOptions) => void
      macChannel: MacUpdateChannel
    }
  ) {}

  publishOffer(
    offer: UpdateStatus,
    options: { eligible: boolean; backgroundCheck: boolean }
  ): void {
    const next = publishUpdateOffer(
      buildUpdateOfferDeps(this.updater, {
        failedAutomaticAttempt: this.failedAutomaticAttempt,
        offeredChangelog: this.offeredChangelog,
        canDownloadAutomatically: (v) => this.canDownloadAutomatically(v),
        exhaustedAutomatic: (v) => this.hasExhaustedAutomaticDownloads(v),
        refreshMacCapability: () => this.refreshMacCapability(),
        startRequiredDownload: () => this.startDownloadAttempt(false, true, false),
        startAutomaticDownload: () => this.downloadOfferAutomatically(),
        revealSuppressedOffer: () => this.revealSuppressedOffer()
      }),
      offer,
      options
    )
    this.failedAutomaticAttempt = next.failedAutomaticAttempt
    this.offeredChangelog = next.offeredChangelog
  }

  hasActiveDownloadAttempt(): boolean {
    return this.activeDownload !== null && !this.activeDownload.waitingForPriorTransfer
  }

  publishDownloadProgress(version: string, percent: number, transferred: number): void {
    this.publishProgress({ state: 'downloading', percent, version }, transferred)
  }

  publishProgress(download: UpdateStatus, transferred?: number): void {
    const { status, teamRules, requiredRestart, macStaging, handoff } = this.updater
    if (download.state === 'downloading') {
      if (!this.acceptDownloadingUpdate(download, transferred)) {
        return
      }
      status.send(
        teamRules.requires(download.version)
          ? { ...download, ...teamRules.requiredStatusFields() }
          : download
      )
      return
    }
    if (download.state === 'downloaded') {
      macStaging.finish()
      if (teamRules.hold(download.version)) {
        return
      }
      this.failedAutomaticAttempt = null
      const attempt = this.activeDownload
      if (attempt && attempt.version === download.version) {
        this.clearActiveDownload(attempt)
        recordDownloadOutcome(attempt.automatic, attempt.required, 'succeeded', 'none')
      }
      if (teamRules.requires(download.version)) {
        requiredRestart.publishDownload(download)
        return
      }
      if (!handoff.isRequested) {
        status.send(download)
      }
      return
    }
    if (this.activeDownload) {
      if (download.state === 'error' && download.recovery?.kind === 'linux-package-install') {
        this.clearActiveDownload(this.activeDownload)
      } else if (
        download.state === 'idle' ||
        download.state === 'not-available' ||
        download.state === 'error'
      ) {
        this.invalidateActiveAttempt()
      }
    }
    status.send(download)
  }

  /** Settles event-only download failures (e.g. macOS Squirrel errors after HTTP finish) once. */
  handleDownloadErrorEvent(err: unknown): boolean {
    const attempt = this.activeDownload
    if (!attempt) {
      return false
    }
    if (!attempt.waitingForPriorTransfer) {
      this.settleDownloadError(attempt, err)
    }
    return true
  }

  invalidateActiveAttempt(): void {
    this.nextAttemptId += 1
    this.pendingRetry = null
    if (this.activeDownload) {
      this.activeDownload.token?.cancel()
      this.clearActiveDownload(this.activeDownload)
    }
    this.updater.available.endDownload()
  }

  dispose(): void {
    this.invalidateActiveAttempt()
    this.checkingLinuxInstallabilityGeneration = null
    this.failedAutomaticAttempt = null
    this.offeredChangelog = null
  }

  downloadOfferAutomatically(): void {
    const { check, status } = this.updater
    if (
      !check.launchPending &&
      status.current.state === 'available' &&
      !status.current.externallyManaged &&
      this.canDownloadAutomatically(status.current.version)
    ) {
      this.download(true)
    }
  }

  revealSuppressedOffer(): void {
    revealSuppressedUpdateOffer(this.updater)
  }

  async refreshMacCapability(): Promise<void> {
    if (process.platform === 'darwin') {
      await this.updater.macChannel.refresh(
        app.isPackaged,
        app.getVersion(),
        this.updater.available.version
      )
    }
  }

  macUpdateReason() {
    return macUpdateReasonFor(this.updater)
  }

  private acceptDownloadingUpdate(
    download: Extract<UpdateStatus, { state: 'downloading' }>,
    transferred?: number
  ): boolean {
    return acceptDownloadingUpdateProgress(
      this.activeDownload,
      download,
      this.updater.macStaging.version !== null,
      transferred,
      (attempt) => this.clearStallTimer(attempt),
      (attempt) => this.armStallTimer(attempt)
    )
  }

  private hasExhaustedAutomaticDownloads(version: string): boolean {
    return (
      this.failedAutomaticAttempt?.version === version &&
      this.failedAutomaticAttempt.count >= MAX_AUTO_DOWNLOAD_ATTEMPTS
    )
  }

  private canDownloadAutomatically(version: string): boolean {
    const signed = process.platform !== 'darwin' || this.macUpdateReason() === 'available'
    return (
      signed &&
      isEligibleAutomaticDownload(
        this.updater,
        version,
        this.hasExhaustedAutomaticDownloads(version)
      )
    )
  }

  private isAttemptActive(attempt: ActiveDownload): boolean {
    return this.activeDownload === attempt && this.nextAttemptId === attempt.id
  }

  private clearStallTimer(attempt: ActiveDownload): void {
    clearTimeout(attempt.stallTimer ?? undefined)
    attempt.stallTimer = null
  }

  private clearActiveDownload(attempt: ActiveDownload): void {
    this.clearStallTimer(attempt)
    if (this.pendingRetry === attempt) {
      this.pendingRetry = null
    }
    this.updater.macStaging.finish()
    attempt.token?.dispose()
    if (this.activeDownload === attempt) {
      this.activeDownload = null
    }
  }

  private armStallTimer(attempt: ActiveDownload): void {
    this.clearStallTimer(attempt)
    attempt.stallTimer = setTimeout(() => {
      if (this.isAttemptActive(attempt)) {
        attempt.token?.cancel()
        this.settleAttemptFailure(attempt, 'download_stalled')
      }
    }, AUTO_DOWNLOAD_STALL_TIMEOUT_MS)
    attempt.stallTimer.unref?.()
  }

  private settleDownloadError(attempt: ActiveDownload, err: unknown): void {
    const { message, reason } = classifyDownloadError(err)
    this.settleAttemptFailure(attempt, reason, message, err)
  }

  private settleAttemptFailure(
    attempt: ActiveDownload,
    reason: 'download_stalled' | 'download_error' | 'signature_check_blocked',
    message?: string,
    sourceError?: unknown
  ): void {
    if (!this.isAttemptActive(attempt)) {
      return
    }
    const { available, feed, schedule, status, teamRules } = this.updater
    this.clearActiveDownload(attempt)
    this.failedAutomaticAttempt = applyDownloadAttemptFailure(
      {
        available,
        feed,
        schedule,
        status,
        teamRules,
        failedAutomaticAttempt: this.failedAutomaticAttempt,
        offeredChangelog: this.offeredChangelog,
        canDownloadAutomatically: (version) => this.canDownloadAutomatically(version),
        retryIntervalMs: AUTO_UPDATE_RETRY_INTERVAL_MS
      },
      attempt,
      reason,
      message,
      sourceError
    )
  }

  private admitMacDownload(
    version: string,
    silent: boolean,
    probed: boolean,
    retry: () => void
  ): boolean {
    return admitMacUpdateDownload(
      this.updater,
      () => this.refreshMacCapability(),
      version,
      silent,
      probed,
      retry
    )
  }

  private isDownloadBusy(automatic: boolean): boolean {
    const { feed, available, macStaging, handoff } = this.updater
    return (
      feed.isSelectingBuild ||
      handoff.isAdmitted ||
      macStaging.version !== null ||
      available.isDownloadInFlight ||
      (automatic && this.activeNativeDownload !== null)
    )
  }

  download(automatic = false, remote = false): void {
    this.startDownloadAttempt(automatic, automatic || remote, false)
  }

  private startDownloadAttempt(automatic: boolean, silent: boolean, probed: boolean): void {
    const { available, status, teamRules } = this.updater
    if (
      this.isDownloadBusy(automatic) ||
      this.checkingLinuxInstallabilityGeneration === available.offerGeneration
    ) {
      return
    }
    // Retain the available version after errors so Retry Download still works.
    const canStart =
      status.current.state === 'available' ||
      (status.current.state === 'error' && available.isInstallable())
    const version =
      status.current.state === 'available' ? status.current.version : available.version
    if (
      !canStart ||
      !version ||
      teamRules.hold(version) ||
      (automatic && this.hasExhaustedAutomaticDownloads(version))
    ) {
      return
    }
    if (process.platform !== 'linux') {
      this.continueDownload(version, automatic, silent, probed)
      return
    }
    // Enforce host installability in main for older renderers and direct IPC callers.
    this.checkingLinuxInstallabilityGeneration = launchLinuxExternallyManagedCheck(
      this.updater,
      {
        isExternallyManaged: isExternallyManagedLinuxInstall,
        isDownloadBusy: (auto) => this.isDownloadBusy(auto),
        canDownloadAutomatically: (v) => this.canDownloadAutomatically(v),
        recordBlocked: (v, auto) => {
          recordUpdaterLifecycle('linux_package_externally_managed_download_blocked', {
            version: v
          })
          recordDownloadOutcome(auto, false, 'deferred', 'externally_managed')
        },
        onAllowed: () => this.continueDownload(version, automatic, silent, probed),
        onSettled: (gen) => {
          if (this.checkingLinuxInstallabilityGeneration === gen) {
            this.checkingLinuxInstallabilityGeneration = null
          }
        },
        codedErrorMessage: () => updaterCodedMessage('linuxPackageExternallyManaged')
      },
      version,
      automatic
    )
  }

  private continueDownload(
    version: string,
    automatic: boolean,
    silent = false,
    probed = false
  ): void {
    const { feed, available, status, teamRules, macChannel } = this.updater
    const required = teamRules.requires(version)
    if (this.updater.preparation.deferUnsupervisedServe('download', version)) {
      recordDownloadOutcome(automatic, required, 'deferred', 'serve_unsupervised')
      return
    }
    // The offered release may have been withdrawn; check again instead of asking for it once more.
    if (status.current.state === 'error' && available.needsRecheckOnRetry) {
      available.clear()
      this.updater.recheck(
        isPerfPrereleaseTag(version) ? { includePerfPrerelease: true } : undefined
      )
      return
    }
    this.updater.macStaging.finish()
    if (this.activeDownload) {
      this.invalidateActiveAttempt()
    }
    const retry = (): void => this.startDownloadAttempt(automatic, silent, true)
    if (!this.admitMacDownload(version, silent, probed, retry)) {
      return
    }
    this.nextAttemptId += 1
    const attempt = createActiveDownload({
      id: this.nextAttemptId,
      version,
      automatic,
      required,
      localBuild: feed.source === 'local',
      pinnedBuild: feed.isPinnedBuild,
      waitingForPriorTransfer: this.activeNativeDownload !== null
    })
    this.activeDownload = attempt
    available.beginDownload(version, automatic)
    const localResign =
      process.platform === 'darwin' &&
      macChannel.capability.kind === 'local-resign' &&
      feed.source === 'release' &&
      !feed.isPinnedBuild
    if (localResign) {
      feed.autoUpdater().autoInstallOnAppQuit = false
    }
    beginMacUpdateDownload()
    // Acknowledge acceptance before setup delays progress events so the card responds immediately.
    status.send({
      state: 'downloading',
      percent: 0,
      version,
      ...(required ? teamRules.requiredStatusFields() : {})
    })
    this.armStallTimer(attempt)
    const runAttempt = () => this.startOrQueueAttempt(attempt, localResign)
    // Prepare before download because Squirrel stages on completion unless staging is deferred to install.
    const staging =
      localResign || this.updater.quitTimeInstall.isMacStagingDeferred()
        ? null
        : prepareThisProcessShipItStaging()
    void (staging ? staging.then(runAttempt) : runAttempt())
  }

  private startOrQueueAttempt(attempt: ActiveDownload, localResign = false): void {
    if (!this.isAttemptActive(attempt)) {
      return
    }
    if (this.activeNativeDownload !== null && !localResign) {
      attempt.waitingForPriorTransfer = true
      this.pendingRetry = attempt
      return
    }
    attempt.waitingForPriorTransfer = false
    void this.launchNativeTransfer(attempt, localResign)
  }

  private drainPendingRetry(): void {
    const next = this.pendingRetry
    this.pendingRetry = null
    if (!next || !this.isAttemptActive(next)) {
      return
    }
    next.waitingForPriorTransfer = false
    this.armStallTimer(next)
    void this.launchNativeTransfer(next)
  }

  private async launchNativeTransfer(attempt: ActiveDownload, localResign = false): Promise<void> {
    const { feed, available, teamRules, macChannel } = this.updater
    if (!this.isAttemptActive(attempt)) {
      return
    }
    if (teamRules.hold(attempt.version)) {
      this.clearActiveDownload(attempt)
      available.endDownload()
      return
    }
    if (localResign) {
      await runMacLocalResignDownload(
        {
          macChannel,
          feed,
          available,
          isActive: () => this.isAttemptActive(attempt),
          publishProgress: (next) => this.publishProgress(next),
          onError: (err) => this.settleDownloadError(attempt, err)
        },
        attempt.version
      )
      return
    }
    void prestageBunAotRuntimeForUpdate(attempt.version)
    try {
      prepareElectronUpdaterProxySession()
      const updater = feed.autoUpdater()
      const downloadPromise = attempt.token
        ? updater.downloadUpdate(attempt.token)
        : updater.downloadUpdate()
      this.activeNativeDownload = attempt
      await downloadPromise
    } catch (err) {
      if (this.isAttemptActive(attempt)) {
        this.settleDownloadError(attempt, err)
      }
    } finally {
      if (this.activeNativeDownload === attempt) {
        this.activeNativeDownload = null
        this.drainPendingRetry()
      }
    }
  }
}
