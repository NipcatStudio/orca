import { app, shell } from 'electron'
import { resolveUnsignedMacReleaseDownloadUrl } from '../macos-squirrel-signature'
import { UpdaterMacInstallPreflight } from '../updater-mac-install-preflight'
import { setMacInstallPreflightInProgress } from '../updater-mac-install'
import * as sessions from '../../lifecycle/updater-installer-session-release'

export abstract class MacInstallLifecycle extends UpdaterMacInstallPreflight {
  protected abstract commitInFlightInstall(): void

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
    automatic: boolean,
    remote: boolean,
    probed: boolean,
    retry: () => void
  ): boolean {
    if (process.platform !== 'darwin') {
      return true
    }
    if (!probed && !remote && this.macChannel.capability.kind !== 'native') {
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
    if (automatic || remote) {
      return false
    }
    if (
      reason === 'mac-keychain' ||
      reason === 'mac-recovery' ||
      this.activeUpdateSource !== 'release'
    ) {
      this.sendErrorStatus(
        reason === 'mac-keychain'
          ? 'Unlock your login keychain and allow codesign to use the current signing key, or download manually.'
          : 'Automatic installation is unavailable for this build. Download manually.',
        true
      )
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
