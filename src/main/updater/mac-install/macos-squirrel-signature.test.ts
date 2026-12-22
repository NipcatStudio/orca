import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MAIN_RELEASE_REPO_URL } from '../../../shared/updater/release-channel'

const { runProcessMock, requestReleaseHeadMock, resolveSignedAssetUrlMock } = vi.hoisted(() => ({
  runProcessMock: vi.fn(),
  requestReleaseHeadMock: vi.fn(),
  resolveSignedAssetUrlMock: vi.fn()
}))

vi.mock('@orca/process-host', () => ({
  runProcess: runProcessMock
}))

vi.mock('../releases/updater-github-private-assets', () => ({
  resolveAuthenticatedReleaseAssetSignedUrl: resolveSignedAssetUrlMock
}))

vi.mock('../releases/updater-release-readiness', () => ({
  getReleaseAssetUrl: (tag: string, asset: string) =>
    `${MAIN_RELEASE_REPO_URL}/releases/download/${tag}/${asset}`,
  requestReleaseHead: requestReleaseHeadMock
}))

import {
  clearMacDeveloperIdSignatureCacheForTests,
  hasMacDeveloperIdSignature,
  parseMacCodesignHasDeveloperId,
  resolveUnsignedMacReleaseDownloadUrl
} from './macos-squirrel-signature'

describe('macos-squirrel-signature', () => {
  beforeEach(() => {
    clearMacDeveloperIdSignatureCacheForTests()
    runProcessMock.mockReset()
    requestReleaseHeadMock.mockReset()
    resolveSignedAssetUrlMock.mockReset()
    resolveSignedAssetUrlMock.mockResolvedValue(null)
  })

  it('distinguishes Apple Developer ID signatures from ad-hoc signatures', () => {
    expect(
      parseMacCodesignHasDeveloperId(
        'Authority=Developer ID Application: Example Corp (TEAM123)\nAuthority=Developer ID Certification Authority'
      )
    ).toBe(true)
    expect(parseMacCodesignHasDeveloperId('Signature=adhoc\nTeamIdentifier=not set')).toBe(false)
  })

  it('caches codesign inspection per bundle path via @orca/process-host', async () => {
    runProcessMock.mockResolvedValue({
      code: 0,
      timedOut: false,
      outputTruncated: false,
      stdout: '',
      stderr: 'Signature=adhoc\n'
    })

    const exe = 'dist/Orca.app/Contents/MacOS/Orca'
    await expect(hasMacDeveloperIdSignature(exe, 'darwin')).resolves.toBe(false)
    await expect(hasMacDeveloperIdSignature(exe, 'darwin')).resolves.toBe(false)
    expect(runProcessMock).toHaveBeenCalledTimes(1)
  })

  it('prefers authenticated presigned .dmg URL for private NipcatStudio releases and falls back cleanly', async () => {
    resolveSignedAssetUrlMock.mockResolvedValueOnce(
      'https://objects.githubusercontent.com/github-production-release-asset/orca-macos-arm64.dmg?sig=1'
    )
    await expect(resolveUnsignedMacReleaseDownloadUrl('1.4.310-nipcat.1', 'arm64')).resolves.toBe(
      'https://objects.githubusercontent.com/github-production-release-asset/orca-macos-arm64.dmg?sig=1'
    )
    expect(requestReleaseHeadMock).not.toHaveBeenCalled()

    requestReleaseHeadMock.mockResolvedValueOnce({
      statusCode: 302,
      redirectUrl: '/release-asset/orca-macos-arm64.dmg'
    })
    await expect(resolveUnsignedMacReleaseDownloadUrl('1.4.310-nipcat.1', 'arm64')).resolves.toBe(
      `${MAIN_RELEASE_REPO_URL}/releases/download/v1.4.310-nipcat.1/orca-macos-arm64.dmg`
    )

    requestReleaseHeadMock.mockResolvedValueOnce({ statusCode: 404 })
    await expect(resolveUnsignedMacReleaseDownloadUrl('1.4.310-nipcat.1', 'arm64')).resolves.toBe(
      `${MAIN_RELEASE_REPO_URL}/releases/tag/v1.4.310-nipcat.1`
    )
  })
})
