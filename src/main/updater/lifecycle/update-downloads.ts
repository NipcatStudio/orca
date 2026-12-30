import { app, shell } from 'electron'
import { prestageBunAotRuntimeForUpdate } from '../../bun-runtime/bun-aot-runtime-lifecycle'
import { errorMessage } from '../../../shared/errors/error-message'
import type { UpdateStatus } from '../../../shared/updater/update-status-types'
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
import { resolveUnsignedMacReleaseDownloadUrl } from '../mac-install/macos-squirrel-signature'
import type { MacUpdateChannel } from '../mac-install/nipcat/channel'
import type { UpdateFeed } from '../releases/update-feed'
import { recordUpdaterLifecycle } from '../updater-lifecycle-diagnostics'
import type { AvailableUpdate } from './available-update'
import { prepareElectronUpdaterProxySession } from './electron-updater-proxy-session'
import type { TeamUpdateRules } from './team-update-rules'
import type { UpdateStatusPublisher } from './update-status-publisher'
import type { UpdaterSettings } from './updater-settings'
import { AUTO_UPDATE_RETRY_INTERVAL_MS } from './updater-state'

/** Offers a found update, downloads it, and passes a finished download on to be installed. */
export class UpdateDownloads {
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
      macChannel: MacUpdateChannel
    }
  ) {}

  publishOffer(
    offer: UpdateStatus,
    { eligible, backgroundCheck }: { eligible: boolean; backgroundCheck: boolean }
  ): void {
    const { available, check, status, teamRules, quitTimeInstall } = this.updater
    if (offer.state === 'available' && teamRules.hold(offer.version)) {
      return
    }
    const required = offer.state === 'available' && teamRules.requires(offer.version)
    if (offer.state === 'available') {
      quitTimeInstall.applyToOffer(required)
    }
    available.setAutomaticOffer(
      eligible && backgroundCheck && offer.state === 'available' ? offer.version : null
    )
    const autoDownload =
      backgroundCheck &&
      check.queuedUserCheck === null &&
      offer.state === 'available' &&
      this.canDownloadAutomatically(offer.version)
    status.send(
      required
        ? { ...offer, ...teamRules.requiredStatusFields() }
        : autoDownload
          ? { ...offer, automaticDownload: true }
          : offer
    )
    if (required && offer.state === 'available' && !offer.externallyManaged) {
      this.startDownloadAttempt(false, true, false)
    } else if (autoDownload) {
      this.downloadOfferAutomatically()
    }
  }

  publishProgress(download: UpdateStatus): void {
    const {
      settings,
      available,
      status,
      teamRules,
      requiredRestart,
      macStaging,
      handoff,
      installs
    } = this.updater
    if (download.state === 'downloading' && teamRules.requires(download.version)) {
      status.send({ ...download, ...teamRules.requiredStatusFields() })
      return
    }
    if (download.state === 'downloaded') {
      macStaging.finish()
      if (teamRules.hold(download.version)) {
        return
      }
      if (teamRules.requires(download.version)) {
        requiredRestart.publishDownload(download)
        return
      }
    }
    if (download.state !== 'downloaded' || !available.isAutomaticDownload(download.version)) {
      status.send(download)
      return
    }
    if (handoff.isRequested) {
      return
    }
    const automatic = settings.isAutomaticDownloadAndInstallEnabled()
    status.send(automatic ? { ...download, installing: true } : download, { force: true })
    if (automatic) {
      installs.request('automatic')
    }
  }

  downloadOfferAutomatically(): void {
    const { check, status } = this.updater
    if (
      !check.launchPending &&
      status.current.state === 'available' &&
      this.canDownloadAutomatically(status.current.version)
    ) {
      this.download(true)
    }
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
    const { feed, settings, available, macChannel } = this.updater
    return macChannel.reason(
      feed.source,
      settings.installMode,
      app.getVersion(),
      available.version,
      feed.isPinnedBuild
    )
  }

  private canDownloadAutomatically(version: string): boolean {
    const { settings, feed, available, quitTimeInstall } = this.updater
    const signed = process.platform !== 'darwin' || this.macUpdateReason() === 'available'
    return (
      signed &&
      app.isPackaged &&
      settings.isAutomaticDownloadAndInstallEnabled() &&
      quitTimeInstall.isSupported &&
      available.isAutomaticOffer(version) &&
      feed.isRoutine
    )
  }

  private admitMacDownload(
    version: string,
    silent: boolean,
    probed: boolean,
    retry: () => void
  ): boolean {
    if (process.platform !== 'darwin') {
      return true
    }
    const { feed, available, status, macChannel } = this.updater
    if (!probed && macChannel.capability.kind !== 'native') {
      available.beginDownload(version, false)
      const offer = status.current
      void this.refreshMacCapability().then(() => {
        available.endDownload()
        if (status.current === offer && available.version === version) {
          retry()
        }
      })
      return false
    }
    const reason = this.macUpdateReason()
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

  download(automatic = false, remote = false): void {
    this.startDownloadAttempt(automatic, automatic || remote, false)
  }

  private startDownloadAttempt(automatic: boolean, silent: boolean, probed: boolean): void {
    const {
      feed,
      available,
      status,
      schedule,
      teamRules,
      quitTimeInstall,
      macStaging,
      handoff,
      preparation,
      macChannel
    } = this.updater
    if (
      feed.isSelectingBuild ||
      handoff.isAdmitted ||
      macStaging.version !== null ||
      available.isDownloadInFlight
    ) {
      return
    }
    // Retain the available version after errors so Retry Download still works.
    const canStart =
      status.current.state === 'available' ||
      (status.current.state === 'error' && available.isInstallable())
    if (!canStart) {
      return
    }
    const version =
      status.current.state === 'available' ? status.current.version : available.version
    if (!version || teamRules.hold(version)) {
      return
    }
    // Enforce host installability in main for older renderers and direct IPC callers.
    if (isExternallyManagedLinuxInstall()) {
      recordUpdaterLifecycle('linux_package_externally_managed_download_blocked', {
        version
      })
      // A refused Linux pin still owns the release feed; unwind it or background checks remain disabled.
      available.clear()
      feed.restoreRelease()
      status.send({
        state: 'error',
        ...updaterCodedMessage('linuxPackageExternallyManaged'),
        version,
        retryable: false
      })
      return
    }
    if (preparation.deferUnsupervisedServe('download', version)) {
      return
    }
    const retry = (): void => this.startDownloadAttempt(automatic, silent, true)
    if (!this.admitMacDownload(version, silent, probed, retry)) {
      return
    }
    macStaging.finish()
    available.beginDownload(version, automatic)
    const localBuildDownload = feed.source === 'local'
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
    const required = teamRules.requires(version)
    status.send({
      state: 'downloading',
      percent: 0,
      version,
      ...(required ? teamRules.requiredStatusFields() : {})
    })
    const startDownload = async (): Promise<void> => {
      if (teamRules.hold(version)) {
        available.endDownload()
        return
      }
      try {
        if (localResign) {
          const ready = await macChannel.download(app.getVersion(), version, (percent) =>
            this.publishProgress({ state: 'downloading', version, percent })
          )
          if (ready && available.version === version && feed.source === 'release') {
            this.publishProgress({
              state: 'downloaded',
              version,
              ...(available.releaseUrl ? { releaseUrl: available.releaseUrl } : {})
            })
          }
          return
        }
        void prestageBunAotRuntimeForUpdate(version)
        prepareElectronUpdaterProxySession()
        await feed.autoUpdater().downloadUpdate()
      } catch (err) {
        available.endDownload()
        const message = errorMessage(err)
        if (localBuildDownload) {
          status.sendLocalBuildError(message)
        } else {
          status.sendError(message)
          if (teamRules.requires(version)) {
            schedule.scheduleIn(AUTO_UPDATE_RETRY_INTERVAL_MS)
          }
        }
      }
    }
    // Prepare before download because Squirrel stages on completion unless staging is deferred to install.
    const preparingStaging =
      localResign || quitTimeInstall.isMacStagingDeferred()
        ? null
        : prepareThisProcessShipItStaging()
    if (preparingStaging) {
      void preparingStaging.then(startDownload)
    } else {
      void startDownload()
    }
  }
}
