import path from 'node:path'
import { runProcess } from '@orca/process-host'
import {
  MAIN_RELEASE_REPO,
  getReleaseNotesUrlForVersion,
  normalizeTagToVersion
} from '../../../shared/updater/release-channel'
import { resolveAuthenticatedReleaseAssetSignedUrl } from '../releases/updater-github-private-assets'
import { getReleaseAssetUrl, requestReleaseHead } from '../releases/updater-release-readiness'

const DEVELOPER_ID_AUTHORITY_RE = /^Authority=Developer ID Application:/m
const cachedDeveloperIdSignatureByBundle = new Map<string, Promise<boolean>>()

export function parseMacCodesignHasDeveloperId(codesignOutput: string): boolean {
  return DEVELOPER_ID_AUTHORITY_RE.test(codesignOutput)
}

export function clearMacDeveloperIdSignatureCacheForTests(): void {
  cachedDeveloperIdSignatureByBundle.clear()
}

export function resolveMacAppBundlePath(executable = process.execPath): string | null {
  if (!executable.includes('.app/Contents/MacOS/')) {
    return null
  }
  return path.dirname(path.dirname(path.dirname(executable)))
}

/** Squirrel.Mac / ShipIt refuses in-place replacement unless the installed bundle carries a Developer ID signature. */
export function hasMacDeveloperIdSignature(
  executable = process.execPath,
  platform: NodeJS.Platform = process.platform
): Promise<boolean> {
  if (platform !== 'darwin') {
    return Promise.resolve(false)
  }
  const bundlePath = resolveMacAppBundlePath(executable)
  if (!bundlePath) {
    return Promise.resolve(false)
  }
  const cached = cachedDeveloperIdSignatureByBundle.get(bundlePath)
  if (cached) {
    return cached
  }
  const probe = (async (): Promise<boolean> => {
    try {
      const result = await runProcess({
        program: '/usr/bin/codesign',
        args: ['-dv', '--verbose=2', bundlePath],
        timeoutMs: 5_000,
        maxOutputBytes: 256 * 1024,
        killOnOutputLimit: true
      })
      if (result.code !== 0 || result.timedOut || result.outputTruncated) {
        return false
      }
      return parseMacCodesignHasDeveloperId(`${result.stderr}\n${result.stdout}`)
    } catch {
      return false
    }
  })()
  cachedDeveloperIdSignatureByBundle.set(bundlePath, probe)
  return probe
}

export function getMacReleaseDmgAssetName(arch: string = process.arch): string {
  return `orca-macos-${arch === 'x64' ? 'x64' : 'arm64'}.dmg`
}

export async function resolveUnsignedMacReleaseDownloadUrl(
  version: string,
  arch: string = process.arch
): Promise<string> {
  const tag = `v${normalizeTagToVersion(version)}`
  const assetName = getMacReleaseDmgAssetName(arch)
  const signedUrl = await resolveAuthenticatedReleaseAssetSignedUrl(
    MAIN_RELEASE_REPO,
    tag,
    assetName
  )
  if (signedUrl) {
    return signedUrl
  }
  const dmgUrl = getReleaseAssetUrl(tag, assetName)
  const head = await requestReleaseHead(dmgUrl, 'manual')
  if (head && head.statusCode >= 200 && head.statusCode < 400) {
    return dmgUrl
  }
  return getReleaseNotesUrlForVersion(version)
}
