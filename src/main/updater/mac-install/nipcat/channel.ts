import { rm } from '../../../filesystem/asar-transparent-fs'
import { isNipcatStableVersion } from '#shared/updater/release-channel'
import { compareAppVersions } from '#shared/app-lifecycle/identity/app-version'
import { directoryID, probeMac, type Capability } from './install-capability'
import { handoff, MacCommitUncertainError, recoveryRequired } from './install-handoff'
import { stageBundle, type Staged } from './stage-bundle'

async function discard(staged: Staged): Promise<void> {
  if (
    (await directoryID(staged.root)) === staged.rootID &&
    (await directoryID(staged.candidate)) === staged.newID
  ) {
    await rm(staged.root, { recursive: true, force: true })
  }
}

export class MacUpdateChannel {
  capability: Capability = { kind: 'unknown', reason: 'mac-probing' }
  private pending: Promise<void> | null = null
  private attempt: AbortController | null = null
  private staged: Staged | null = null
  private handedOff = false
  private preparing = false

  refresh(packaged: boolean, current: string, version: string | null): Promise<void> {
    if (!this.pending) {
      this.pending = probeMac(packaged, current)
        .then(async (capability) => {
          if (this.handedOff) {
            this.capability = { kind: 'manual', reason: 'mac-recovery' }
            return
          }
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
    version: string | null,
    pinned = false
  ): Capability['reason'] {
    if (this.handedOff) {
      return 'mac-recovery'
    }
    if (
      this.capability.kind === 'local-resign' &&
      (source !== 'release' ||
        pinned ||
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
    if (staged && !this.preparing) {
      void discard(staged).catch(() => undefined)
    }
  }

  get active(): boolean {
    return this.attempt !== null
  }
  get ready(): boolean {
    return this.staged !== null
  }
  get isHandedOff(): boolean {
    return this.handedOff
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
        await discard(staged)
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
    } finally {
      if (this.attempt === attempt) {
        this.attempt = null
      }
    }
  }

  async install(
    current: string,
    version: string,
    profile: string,
    canCommit: () => boolean
  ): Promise<void> {
    if (this.handedOff) {
      throw new MacCommitUncertainError()
    }
    const staged = this.staged
    if (this.preparing || !staged || staged.manifest.version !== version) {
      throw new Error('Update is no longer staged')
    }
    this.preparing = true
    try {
      await handoff(staged, current, profile, () => this.staged === staged && canCommit(), {
        onCommitSent: () => {
          this.handedOff = true
        }
      })
    } finally {
      this.preparing = false
    }
  }
}
