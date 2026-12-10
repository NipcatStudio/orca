import { describe, expect, it } from 'vitest'
import {
  MAIN_RELEASE_REPO,
  MAIN_RELEASE_REPO_URL,
  getReleaseNotesUrlForVersion,
  getReleaseRepoForChannel,
  getVersionChannel,
  hasDedicatedReleaseRepo,
  isNipcatStableVersion,
  isReleaseChannel,
  parseDevBuildStamp
} from './release-channel'

// The daily channel was retired; installs and settings from that era must degrade to the main release feed.
describe('retired daily release channel', () => {
  const legacyDailyVersion = '1.4.178-daily.202611281200'

  it('rejects a persisted daily override', () => {
    expect(isReleaseChannel('daily')).toBe(false)
    expect(isReleaseChannel('rc')).toBe(true)
  })

  it('routes an installed daily build to the main repo as a prerelease', () => {
    const channel = getVersionChannel(legacyDailyVersion)
    expect(channel).toBe('rc')
    expect(channel && hasDedicatedReleaseRepo(channel)).toBe(false)
    expect(parseDevBuildStamp(legacyDailyVersion)).toBeNull()
    expect(getReleaseRepoForChannel(channel ?? 'stable')).toBe(MAIN_RELEASE_REPO)
  })

  it('still classifies the remaining dev channels', () => {
    expect(getVersionChannel('1.4.178-hourly.202611281200')).toBe('hourly')
    expect(getVersionChannel('v1.4.178-adhoc.20261128120000')).toBe('adhoc')
  })

  it('classifies nipcat release builds onto the main stable channel', () => {
    expect(isNipcatStableVersion('v1.4.310-nipcat.1')).toBe(true)
    expect(getVersionChannel('1.4.310-nipcat.1')).toBe('stable')
    expect(getVersionChannel('v1.4.310-nipcat.2')).toBe('stable')
    expect(getReleaseRepoForChannel('stable')).toBe(MAIN_RELEASE_REPO)
    expect(getReleaseRepoForChannel('rc')).toBe(MAIN_RELEASE_REPO)
    expect(getReleaseRepoForChannel('hourly')).toBe('NipcatStudio/orca-hourly')
    expect(getReleaseRepoForChannel('adhoc')).toBe('NipcatStudio/orca-adhoc')
    expect(getReleaseNotesUrlForVersion('1.4.310-nipcat.1')).toBe(
      `${MAIN_RELEASE_REPO_URL}/releases/tag/v1.4.310-nipcat.1`
    )
  })
})
