import { describe, expect, it } from 'vitest'
import {
  parseNipcatReleaseTag,
  parseUpstreamStableTag,
  planNipcatUpstreamFollow,
  selectLatestUpstreamStableTag
} from './nipcat-follow-upstream-release.mjs'

describe('nipcat-follow-upstream-release', () => {
  it('selects the highest non-draft, non-prerelease desktop stable tag from upstream releases', () => {
    expect(parseUpstreamStableTag('v1.4.310')).toEqual({
      tag: 'v1.4.310',
      major: 1,
      minor: 4,
      patch: 310
    })
    expect(parseUpstreamStableTag('v1.4.310-rc.1')).toBeNull()
    expect(parseUpstreamStableTag('mobile-v1.0.0')).toBeNull()

    const latest = selectLatestUpstreamStableTag([
      { tag_name: 'v1.4.301', draft: false, prerelease: false },
      { tag_name: 'v1.4.312-rc.1', draft: false, prerelease: true },
      { tag_name: 'v1.4.311', draft: true, prerelease: false },
      { tag_name: 'v1.4.310', draft: false, prerelease: false }
    ])
    expect(latest).toBe('v1.4.310')
  })

  it('plans v<upstream>-nipcat.1 when a new upstream stable release appears', () => {
    const plan = planNipcatUpstreamFollow({
      upstreamReleases: [{ tag_name: 'v1.4.310', draft: false, prerelease: false }],
      existingNipcatTags: ['v1.4.301-nipcat.1']
    })
    expect(plan).toEqual({
      action: 'release',
      upstreamTag: 'v1.4.310',
      nipcatTag: 'v1.4.310-nipcat.1',
      nipcatVersion: '1.4.310-nipcat.1'
    })
  })

  it('skips when the latest upstream stable tag already has a Nipcat release unless forceRebuild is set', () => {
    expect(parseNipcatReleaseTag('v1.4.310-nipcat.2')).toEqual({
      tag: 'v1.4.310-nipcat.2',
      upstreamTag: 'v1.4.310',
      major: 1,
      minor: 4,
      patch: 310,
      nipcatRev: 2
    })

    const skipped = planNipcatUpstreamFollow({
      upstreamReleases: [{ tag_name: 'v1.4.310', draft: false, prerelease: false }],
      existingNipcatTags: ['v1.4.310-nipcat.1', 'v1.4.310-nipcat.2']
    })
    expect(skipped).toEqual({
      action: 'skip',
      reason: 'already-released',
      upstreamTag: 'v1.4.310',
      nipcatTag: 'v1.4.310-nipcat.2'
    })

    const forced = planNipcatUpstreamFollow({
      upstreamReleases: [{ tag_name: 'v1.4.310', draft: false, prerelease: false }],
      existingNipcatTags: ['v1.4.310-nipcat.1', 'v1.4.310-nipcat.2'],
      forceRebuild: true
    })
    expect(forced).toEqual({
      action: 'release',
      upstreamTag: 'v1.4.310',
      nipcatTag: 'v1.4.310-nipcat.3',
      nipcatVersion: '1.4.310-nipcat.3'
    })
  })

  it('rejects non-stable requestedUpstreamTag inputs', () => {
    expect(() =>
      planNipcatUpstreamFollow({
        upstreamReleases: [],
        existingNipcatTags: [],
        requestedUpstreamTag: 'v1.4.310-rc.1'
      })
    ).toThrow(/expected desktop stable tag vX\.Y\.Z/)
  })
})
