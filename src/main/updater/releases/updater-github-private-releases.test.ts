import { EventEmitter } from 'node:events'
import http from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { netFetchMock, netRequestMock, resolveTokenMock, rejectTokenMock } = vi.hoisted(() => ({
  netFetchMock: vi.fn(),
  netRequestMock: vi.fn(),
  resolveTokenMock: vi.fn(),
  rejectTokenMock: vi.fn()
}))

vi.mock('electron', () => ({
  net: {
    fetch: netFetchMock,
    request: netRequestMock
  }
}))

vi.mock('../../network/http-client', () => ({
  getMainHttpClient: () => ({
    fetch: netFetchMock,
    request: netRequestMock,
    proxySession: () => null
  })
}))

vi.mock('./updater-release-api-token', () => ({
  resolveReleaseApiToken: resolveTokenMock,
  rejectReleaseApiToken: rejectTokenMock,
  clearReleaseApiTokenNegativeCache: vi.fn()
}))

import { MAIN_RELEASE_REPO, MAIN_RELEASE_REPO_URL } from '#shared/updater/release-channel'
import {
  _resetPrivateReleaseState,
  githubAuthRequiredForUpdatesMessage,
  isRepoConfirmedPrivate,
  wasPrivateReleaseAuthMissing
} from './updater-github-private-releases'
import {
  _resetPrivateReleaseFeedServer,
  resolveReleaseFeedUrlForRepo
} from './updater-github-private-feed-server'
import { fetchLatestStableReleaseTag } from './updater-latest-stable-release'
import { listReleaseBuilds } from './updater-release-builds'
import { fetchReleaseFeedTags } from './updater-release-feed-fetch'
import { getPlatformManifestStatus } from './updater-release-readiness'

const ORIGINAL_PLATFORM = process.platform
const ORIGINAL_ARCH = process.arch

const WINDOWS_MANIFEST = [
  'version: 1.4.310-nipcat.1',
  'files:',
  '  - url: orca-windows-setup.exe',
  '    sha512: test-sha512',
  '    size: 1048576',
  'path: orca-windows-setup.exe',
  'sha512: test-sha512',
  'vendor:',
  '  daemonProtocolVersion: 64'
].join('\n')

function setPlatform(platform: string, arch: string): void {
  Object.defineProperty(process, 'platform', { value: platform })
  Object.defineProperty(process, 'arch', { value: arch })
}

function httpGetRaw(
  url: string
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
      res.on('end', () =>
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        })
      )
      res.on('error', reject)
    })
    req.on('error', reject)
  })
}

describe('private NipcatStudio/orca GitHub release updater', () => {
  const releasePayload = {
    tag_name: 'v1.4.310-nipcat.1',
    name: 'Orca 1.4.310-nipcat.1',
    draft: false,
    prerelease: false,
    published_at: '2026-12-10T02:00:00Z',
    html_url: 'https://github.com/NipcatStudio/orca/releases/tag/v1.4.310-nipcat.1',
    assets: [
      {
        id: 101,
        name: 'stable.yml',
        size: WINDOWS_MANIFEST.length,
        url: 'https://api.github.com/repos/NipcatStudio/orca/releases/assets/101'
      },
      {
        id: 102,
        name: 'orca-windows-setup.exe',
        size: 1_048_576,
        url: 'https://api.github.com/repos/NipcatStudio/orca/releases/assets/102'
      },
      {
        id: 103,
        name: 'orca-windows-setup.exe.blockmap',
        size: 4_096,
        url: 'https://api.github.com/repos/NipcatStudio/orca/releases/assets/103'
      }
    ]
  }

  beforeEach(async () => {
    setPlatform('win32', 'x64')
    netFetchMock.mockReset()
    netRequestMock.mockReset()
    resolveTokenMock.mockReset()
    rejectTokenMock.mockReset()
    _resetPrivateReleaseState()
    await _resetPrivateReleaseFeedServer()
  })

  afterEach(async () => {
    setPlatform(ORIGINAL_PLATFORM, ORIGINAL_ARCH)
    _resetPrivateReleaseState()
    await _resetPrivateReleaseFeedServer()
  })

  it('falls back from private 404 public endpoints to authenticated GitHub REST API and serves manifests + presigned redirects locally', async () => {
    resolveTokenMock.mockResolvedValue({
      token: 'stub',
      rateLimitScope: 'gh:github.com'
    })

    const observedAssetHeaders = new Map<string, Record<string, string>>()

    netFetchMock.mockImplementation(
      async (url: string, init?: { headers?: Record<string, string> }) => {
        if (url === `${MAIN_RELEASE_REPO_URL}/releases.atom`) {
          return new Response('Not Found', { status: 404 })
        }
        if (url.startsWith(`${MAIN_RELEASE_REPO_URL}/releases/download/`)) {
          return new Response('Not Found', { status: 404 })
        }
        if (url === `https://api.github.com/repos/${MAIN_RELEASE_REPO}/releases?per_page=30`) {
          expect(init?.headers?.Authorization).toBe('Bearer stub')
          return new Response(JSON.stringify([releasePayload]), { status: 200 })
        }
        if (
          url ===
          `https://api.github.com/repos/${MAIN_RELEASE_REPO}/releases/tags/v1.4.310-nipcat.1`
        ) {
          expect(init?.headers?.Authorization).toBe('Bearer stub')
          return new Response(JSON.stringify(releasePayload), { status: 200 })
        }
        if (url === 'https://objects.githubusercontent.com/signed/stable.yml?sig=abc') {
          // Storage fetches must never receive GitHub API Authorization headers.
          expect(init?.headers?.Authorization).toBeUndefined()
          return new Response(WINDOWS_MANIFEST, { status: 200 })
        }
        return new Response('Unexpected URL', { status: 500 })
      }
    )

    netRequestMock.mockImplementation(({ url }: { url: string; redirect?: string }) => {
      const headers: Record<string, string> = {}
      const req = Object.assign(new EventEmitter(), {
        setHeader: (key: string, value: string) => {
          headers[key.toLowerCase()] = value
        },
        abort: () => {},
        end: () => {
          observedAssetHeaders.set(url, headers)
          queueMicrotask(() => {
            if (url === `${MAIN_RELEASE_REPO_URL}/releases/latest`) {
              req.emit('response', { statusCode: 404 })
              return
            }
            if (url.endsWith('/releases/assets/101')) {
              req.emit(
                'redirect',
                302,
                'GET',
                'https://objects.githubusercontent.com/signed/stable.yml?sig=abc'
              )
              return
            }
            if (url.endsWith('/releases/assets/102')) {
              req.emit(
                'redirect',
                302,
                'GET',
                'https://objects.githubusercontent.com/signed/orca-windows-setup.exe?sig=xyz'
              )
              return
            }
            req.emit('response', { statusCode: 404 })
          })
        }
      })
      return req
    })

    const tags = await fetchReleaseFeedTags()
    expect(tags).toEqual([
      {
        tag: 'v1.4.310-nipcat.1',
        version: '1.4.310-nipcat.1',
        releasedAt: Date.parse('2026-12-10T02:00:00Z')
      }
    ])
    expect(isRepoConfirmedPrivate(MAIN_RELEASE_REPO)).toBe(true)

    const manifestStatus = await getPlatformManifestStatus('v1.4.310-nipcat.1')
    expect(manifestStatus).toEqual({
      readiness: 'ready',
      daemonProtocolVersion: 64
    })

    const latestStable = await fetchLatestStableReleaseTag('1.4.301', 64)
    expect(latestStable).toEqual({ tag: 'v1.4.310-nipcat.1' })

    const feedBaseUrl = await resolveReleaseFeedUrlForRepo(MAIN_RELEASE_REPO, 'v1.4.310-nipcat.1')
    expect(feedBaseUrl.startsWith('http://127.0.0.1:')).toBe(true)

    const manifestRes = await httpGetRaw(`${feedBaseUrl}/stable.yml`)
    expect(manifestRes.statusCode).toBe(200)
    expect(manifestRes.body).toBe(WINDOWS_MANIFEST)

    const installerRes = await httpGetRaw(`${feedBaseUrl}/orca-windows-setup.exe`)
    expect(installerRes.statusCode).toBe(302)
    expect(installerRes.headers.location).toBe(
      'https://objects.githubusercontent.com/signed/orca-windows-setup.exe?sig=xyz'
    )
    expect(
      observedAssetHeaders.get('https://api.github.com/repos/NipcatStudio/orca/releases/assets/102')
        ?.authorization
    ).toBe('Bearer stub')
  })

  it('marks auth missing and guides the user to `gh auth login` when signed out against private NipcatStudio/orca', async () => {
    resolveTokenMock.mockResolvedValue(null)
    netFetchMock.mockImplementation(async () => new Response('Not Found', { status: 404 }))

    await expect(fetchReleaseFeedTags()).resolves.toBeNull()
    expect(wasPrivateReleaseAuthMissing()).toBe(true)

    await expect(listReleaseBuilds('stable', 'win32', 'x64')).rejects.toThrow(
      githubAuthRequiredForUpdatesMessage(MAIN_RELEASE_REPO)
    )
  })
})
