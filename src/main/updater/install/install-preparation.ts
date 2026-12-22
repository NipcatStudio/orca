import { updaterCodedMessage } from '#shared/updater/updater-failure-copy'
import { hasAutomaticInstallBlockingWork } from '../lifecycle/automatic-install-blocking-work'
import type { TeamUpdateRules } from '../lifecycle/team-update-rules'
import type { UpdateStatusPublisher } from '../lifecycle/update-status-publisher'
import type { UpdaterSettings } from '../lifecycle/updater-settings'
import type { PreQuitCleanupFailureMode, UpdateInstallTrigger } from '../lifecycle/updater-state'
import { chatMoveInstallHeld } from '../lifecycle/chat-move-install-hold'
import { runBeforeUpdateQuitCleanup } from '../lifecycle/updater-before-quit-cleanup'
import { wslMoveInstallHold } from '../lifecycle/updater-wsl-move-install-hold'
import { recordUpdaterLifecycle } from '../updater-lifecycle-diagnostics'
import { prepareRendererForUpdate } from '../../window/renderer-relays/native-unload-coordinator'
import type { InstallHandoff } from './install-handoff'
import type { RequiredTeamRestart } from './required-team-restart'

/** What must hold, and be saved, before a restart may reach the native installer. */
export class InstallPreparation {
  private beforeQuit: (() => void | Promise<void>) | null = null
  private beforeQuitFailure: PreQuitCleanupFailureMode = 'continue'
  private lastDeferredVersion = {
    download: null as string | null,
    install: null as string | null
  }

  constructor(
    private readonly updater: {
      settings: UpdaterSettings
      status: UpdateStatusPublisher
      teamRules: TeamUpdateRules
      handoff: InstallHandoff
      requiredRestart: RequiredTeamRestart
    }
  ) {}

  connect(options: {
    onBeforeQuit?: () => void | Promise<void>
    onBeforeQuitFailure?: PreQuitCleanupFailureMode
  }): void {
    this.beforeQuit = options.onBeforeQuit ?? null
    this.beforeQuitFailure = options.onBeforeQuitFailure ?? 'continue'
    this.lastDeferredVersion = { download: null, install: null }
  }

  deferUnsupervisedServe(phase: 'download' | 'install', version: string): boolean {
    const { settings, status } = this.updater
    if (settings.installMode !== 'unsupported-headless-serve') {
      return false
    }
    const diagnosticVersion = version || 'unknown'
    if (this.lastDeferredVersion[phase] !== diagnosticVersion) {
      this.lastDeferredVersion[phase] = diagnosticVersion
      recordUpdaterLifecycle(
        'headless_serve_install_deferred',
        { phase, version: version || null },
        {
          level: 'warn',
          message: 'Update install deferred while hosting orca serve'
        }
      )
    }
    status.sendError(updaterCodedMessage('serveNotSupervised'), true)
    return true
  }

  canProceed(version: string, trigger: UpdateInstallTrigger): boolean {
    const { settings, status, teamRules, handoff, requiredRestart } = this.updater
    if (teamRules.hold(version) || (trigger === 'team-policy' && !teamRules.requires(version))) {
      handoff.reset()
      status.notifyWindow('updater:quitAndInstallAborted')
      return false
    }
    const automatic = trigger === 'automatic'
    if (automatic && !settings.isAutomaticDownloadAndInstallEnabled()) {
      this.cancelAutomaticInstall(version)
      return false
    }

    const afterDownload = trigger === 'after-download'
    const wslHold = wslMoveInstallHold()
    if (
      !wslHold &&
      !chatMoveInstallHeld() &&
      !((automatic || afterDownload) && hasAutomaticInstallBlockingWork())
    ) {
      return true
    }

    handoff.reset()
    status.notifyWindow('updater:quitAndInstallAborted')
    if (!wslHold) {
      // Live sessions deliberately hold the restart; a clicked update then waits for Restart to Update.
      status.send(
        { state: 'downloaded', version, ...(afterDownload ? {} : { automaticInstallHeld: true }) },
        { force: true }
      )
      return false
    }
    recordUpdaterLifecycle(wslHold.lifecycleEvent, { version: version || null })
    requiredRestart.sendInstallFailure({
      state: 'error',
      version,
      retryAction: 'install',
      message: wslHold.message
    })
    return false
  }

  cancelAutomaticInstall(version: string): void {
    const { status, handoff } = this.updater
    handoff.reset()
    status.send({ state: 'downloaded', version }, { force: true })
  }

  async prepareRenderer(version: string): Promise<boolean> {
    const { status, handoff, requiredRestart } = this.updater
    const window = status.getMainWindow()
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      const cancelPreparation = await prepareRendererForUpdate(window.webContents)
      handoff.holdRendererPreparation(cancelPreparation)
      if (!cancelPreparation) {
        handoff.reset()
        requiredRestart.sendInstallFailure({
          state: 'error',
          version,
          retryAction: 'install',
          ...(status.installsOnNormalQuit(version) ? { installOnQuit: true } : {}),
          ...updaterCodedMessage('automaticInstallCheckpointFailed')
        })
        return false
      }
    }
    return true
  }

  async runBeforeQuitCleanup(): Promise<void> {
    await runBeforeUpdateQuitCleanup({
      onBeforeQuitCleanup: this.beforeQuit,
      onBeforeQuitFailure: this.beforeQuitFailure
    })
  }
}
