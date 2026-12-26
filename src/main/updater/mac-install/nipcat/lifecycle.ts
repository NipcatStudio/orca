import { app, shell } from 'electron'
import { resolveUnsignedMacReleaseDownloadUrl } from '../macos-squirrel-signature'
import { UpdaterMacInstallPreflight } from '../updater-mac-install-preflight'
import { setMacInstallPreflightInProgress } from '../updater-mac-install'
import * as sessions from '../../lifecycle/updater-installer-session-release'
import { withInstallFailureCause } from '../../lifecycle/install-failure-message'

export abstract class MacInstallLifecycle extends UpdaterMacInstallPreflight {
  protected abstract commitInFlightInstall(): void

  protected handleResignedInstallFailure(
    pendingVersion: string,
    preparingProfile: boolean,
    error: unknown
  ): boolean {
    if (this.macChannel.isHandedOff) {
      this.sendToMainWindow('updater:quitAndInstallAborted')
      void this.refreshMacCapability()
      this.sendInstallFailureStatus({
        state: 'error',
        ...(pendingVersion ? { version: pendingVersion } : {}),
        retryable: false,
        message:
          error instanceof Error && error.message
            ? error.message
            : 'The macOS update handoff did not confirm completion. Refresh update status or restart Orca to recover.'
      })
      return true
    }
    if (!preparingProfile && this.macChannel.ready && pendingVersion) {
      this.sendToMainWindow('updater:quitAndInstallAborted')
      this.sendInstallFailureStatus({
        state: 'error',
        version: pendingVersion,
        retryAction: 'install',
        message: withInstallFailureCause('Could not start the macOS update.', error)
      })
      return true
    }
    if (this.macChannel.ready) {
      this.sendToMainWindow('updater:quitAndInstallAborted')
    }
    return false
  }

  protected async installResignedBundle(version: string, canProceed: () => boolean): Promise<void> {
    sessions.freezeWindowListForInstaller()
    await this.macChannel.install(
      app.getVersion(),
      version,
      app.getPath('userData'),
      () => this.quitAndInstallInProgress && this.activeUpdateSource === 'release' && canProceed()
    )
    this.quitAndInstallNativeInvoked = true
    setMacInstallPreflightInProgress(false)
    this.commitInFlightInstall()
    try {
      sessions.releaseSessionsForInstaller()
    } finally {
      app.quit()
    }
  }

  protected admitMacDownload(
    version: string,
    silent: boolean,
    probed: boolean,
    retry: () => void
  ): boolean {
    if (process.platform !== 'darwin') {
      return true
    }
    if (!probed && this.macChannel.capability.kind !== 'native') {
      this.downloadInFlight = true
      const offer = this.currentStatus
      void this.refreshMacCapability().then(() => {
        this.downloadInFlight = false
        if (this.currentStatus === offer && this.availableVersion === version) {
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
    if (this.activeUpdateSource === 'local') {
      this.sendLocalBuildErrorAndRestore(
        'Automatic installation of local builds is unavailable for this macOS build.',
        true
      )
      return false
    }
    if (
      reason === 'mac-keychain' ||
      reason === 'mac-recovery' ||
      this.activeUpdateSource !== 'release' ||
      this.isPinnedBuildActive
    ) {
      const message =
        reason === 'mac-keychain'
          ? 'Unlock your login keychain and allow codesign (including apple-tool: partition access via security set-key-partition-list) to use the current signing key, or download manually.'
          : reason === 'mac-recovery'
            ? 'A previous macOS update needs recovery before automatic updates can resume. Download manually or check nipcat-transaction.json.'
            : 'Automatic installation is unavailable for this build. Download manually.'
      if (this.isPinnedBuildActive) {
        this.clearAvailableUpdateContext()
        this.restoreReleaseUpdateSource()
      }
      this.sendErrorStatus(message, true)
      return false
    }
    this.downloadInFlight = true
    void resolveUnsignedMacReleaseDownloadUrl(version)
      .then((url) => shell.openExternal(url))
      .catch(() => this.sendErrorStatus('Could not open the manual download.', true))
      .finally(() => {
        this.downloadInFlight = false
        if (this.currentStatus.state === 'available') {
          this.sendStatus({ ...this.currentStatus }, { force: true })
        }
      })
    return false
  }
}
