import { rm } from '../../../filesystem/asar-transparent-fs'
import { isNipcatStableVersion } from '../../../../shared/updater/release-channel'
import { compareAppVersions } from '../../../../shared/app-lifecycle/identity/app-version'
import { probeMac, type Capability } from './install-capability'
import { handoff, recoveryRequired } from './install-handoff'
import { stageBundle, type Staged } from './stage-bundle'

export class MacUpdateChannel {
  capability: Capability = { kind: 'unknown', reason: 'mac-probing' }
  private pending: Promise<void> | null = null
  private attempt: AbortController | null = null
  private staged: Staged | null = null
  private handedOff = false

  refresh(packaged: boolean, current: string, version: string | null): Promise<void> {
    if (!this.pending) {
      this.pending = probeMac(packaged, current)
        .then(async (capability) => {
          this.capability =
            capability.kind === 'local-resign' &&
            (await recoveryRequired(capability.destination.target, version ?? '').catch(() => true))
              ? { kind: 'manual', reason: 'mac-recovery' }
              : capability
        })
        .finally(() => {
          this.pending = null
        })
    }
    return this.pending
  }

  reason(
    source: string,
    mode: string,
    current: string,
    version: string | null
  ): Capability['reason'] {
    if (
      this.capability.kind === 'local-resign' &&
      (source !== 'release' ||
        mode !== 'interactive' ||
        (version && (!isNipcatStableVersion(version) || compareAppVersions(version, current) <= 0)))
    ) {
      return 'mac-source'
    }
    return this.capability.reason
  }

  invalidate(): void {
    if (this.handedOff) {
      return
    }
    this.attempt?.abort()
    this.attempt = null
    const staged = this.staged
    this.staged = null
    if (staged) {
      void rm(staged.root, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  get active(): boolean {
    return this.attempt !== null
  }
  get ready(): boolean {
    return this.staged !== null
  }

  async download(
    current: string,
    version: string,
    progress: (percent: number) => void
  ): Promise<boolean> {
    if (this.capability.kind !== 'local-resign') {
      throw new Error('Local signing is unavailable')
    }
    this.invalidate()
    const attempt = new AbortController()
    this.attempt = attempt
    const signal = AbortSignal.any([attempt.signal, AbortSignal.timeout(20 * 60 * 1000)])
    try {
      const { downloadAsset } = await import('./github-download')
      const staged = await stageBundle(
        this.capability.destination,
        current,
        version,
        (name) => downloadAsset(version, name, signal),
        (percent) => {
          if (!signal.aborted) {
            progress(percent)
          }
        },
        signal
      )
      if (attempt.signal.aborted) {
        await rm(staged.root, { recursive: true, force: true })
        return false
      }
      this.staged = staged
      return true
    } catch (error) {
      if (attempt.signal.aborted) {
        return false
      }
      this.invalidate()
      throw error
    }
  }

  async install(
    current: string,
    version: string,
    profile: string,
    canCommit: () => boolean
  ): Promise<void> {
    const staged = this.staged
    if (!staged || staged.manifest.version !== version) {
      throw new Error('Update is no longer staged')
    }
    await handoff(staged, current, profile, () => {
      if (this.staged !== staged || !canCommit()) {
        return false
      }
      this.handedOff = true
      return true
    })
  }
}
