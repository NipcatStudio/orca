import { parse } from 'yaml'
import { getMainHttpClient } from '../../network/http-client'
import { readManifestDaemonProtocolVersion } from '#shared/updater/daemon-protocol-downgrade'
import {
  readLinuxPackageType,
  type LinuxPackageType
} from '../linux-package/linux-update-package-type'
import { GITHUB_RELEASE_STORAGE_HOSTS } from './github-release-storage-hosts'
import { raceWithAbort } from './updater-release-delay'
import {
  buildGitHubApiSignal,
  fetchAuthenticatedReleaseAssets,
  GITHUB_API_TIMEOUT_MS,
  GITHUB_API_VERSION,
  isPlainRecord,
  notePrivateReleaseAuthMissing,
  type CachedReleaseAsset
} from './updater-github-private-releases'
import { rejectReleaseApiToken, resolveReleaseApiToken } from './updater-release-api-token'

const manifestAssetPathname = (value: string): string =>
  (URL.parse(value)?.pathname ?? value).split(/[?#]/, 1)[0]

export function filterLinuxManifestAssets(assetNames: string[], pkg: LinuxPackageType): string[] {
  const ext =
    pkg === 'deb' ? '.deb' : pkg === 'rpm' ? '.rpm' : pkg === 'non-root' ? '.appimage' : ''
  const matching = ext
    ? assetNames.filter((name) => manifestAssetPathname(name).toLowerCase().endsWith(ext))
    : []
  return matching.length > 0 ? matching : assetNames
}

export function isExpectedGitHubAssetRedirect(redirectUrl: string, assetUrl: string): boolean {
  const target = URL.parse(redirectUrl, assetUrl)
  return Boolean(
    target?.protocol === 'https:' &&
    !target.port &&
    !target.username &&
    !target.password &&
    GITHUB_RELEASE_STORAGE_HOSTS.has(target.hostname)
  )
}

export type AssetDownloadLocation =
  | { kind: 'redirect'; url: string }
  | { kind: 'direct'; body: Buffer; contentType: string | null }
  | { kind: 'not-found' | 'unauthorized' | 'unavailable' }

export function requestAssetDownloadLocation(
  apiUrl: string,
  token: string,
  signal?: AbortSignal
): Promise<AssetDownloadLocation> {
  const httpRequest = getMainHttpClient().request
  if (signal?.aborted || typeof httpRequest !== 'function') {
    return Promise.resolve({ kind: 'unavailable' })
  }
  return new Promise((resolve) => {
    // Manual redirect prevents forwarding GitHub's Authorization header to presigned Azure/S3 asset URLs.
    const request = httpRequest({ method: 'GET', url: apiUrl, redirect: 'manual' })
    request.setHeader('Authorization', `Bearer ${token}`)
    request.setHeader('Accept', 'application/octet-stream')
    request.setHeader('X-GitHub-Api-Version', GITHUB_API_VERSION)
    let settled = false
    const settle = (result: AssetDownloadLocation): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const onAbort = (): void => {
      try {
        request.abort()
      } catch {
        // Request may already be closed.
      }
      settle({ kind: 'unavailable' })
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(onAbort, GITHUB_API_TIMEOUT_MS)

    request.on('redirect', (statusCode, _method, redirectUrl) => {
      settle(
        statusCode >= 300 &&
          statusCode < 400 &&
          redirectUrl &&
          isExpectedGitHubAssetRedirect(redirectUrl, apiUrl)
          ? { kind: 'redirect', url: redirectUrl }
          : { kind: 'unavailable' }
      )
      try {
        request.abort()
      } catch {
        // Ignore abort errors after capturing redirect target.
      }
    })
    request.on('response', (response) => {
      const code = response.statusCode
      if (code === 401) {
        rejectReleaseApiToken()
        notePrivateReleaseAuthMissing(true)
        settle({ kind: 'unauthorized' })
        request.abort()
        return
      }
      if (code === 404) {
        settle({ kind: 'not-found' })
        request.abort()
        return
      }
      if (code < 200 || code >= 300) {
        settle({ kind: 'unavailable' })
        request.abort()
        return
      }
      const chunks: Buffer[] = []
      const rawContentType = response.headers['content-type']
      const contentType = Array.isArray(rawContentType)
        ? (rawContentType[0] ?? null)
        : (rawContentType ?? null)
      response.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
      response.on('end', () => settle({ kind: 'direct', body: Buffer.concat(chunks), contentType }))
      response.on('error', () => settle({ kind: 'unavailable' }))
    })
    request.on('error', () => settle({ kind: 'unavailable' }))
    try {
      request.end()
    } catch {
      settle({ kind: 'unavailable' })
    }
  })
}

export async function resolveAuthenticatedReleaseAssetSignedUrl(
  repo: string,
  tag: string,
  assetName: string,
  signal?: AbortSignal
): Promise<string | null> {
  const assets = await fetchAuthenticatedReleaseAssets(repo, tag, signal)
  if (assets === 'not-found' || assets === 'unavailable') {
    return null
  }
  const asset = assets.get(assetName)
  if (!asset || asset.size <= 0) {
    return null
  }
  const credential = await resolveReleaseApiToken()
  if (!credential) {
    return null
  }
  const location = await requestAssetDownloadLocation(asset.apiUrl, credential.token, signal)
  return location.kind === 'redirect' ? location.url : null
}

export async function fetchAuthenticatedReleaseManifestAndAssets(
  repo: string,
  tag: string,
  manifestName: string,
  signal?: AbortSignal
): Promise<
  | { kind: 'ok'; manifestText: string; assets: ReadonlyMap<string, CachedReleaseAsset> }
  | { kind: 'not-ready' | 'unavailable' }
> {
  const assets = await fetchAuthenticatedReleaseAssets(repo, tag, signal)
  if (assets === 'not-found') {
    return { kind: 'not-ready' }
  }
  if (assets === 'unavailable') {
    return { kind: 'unavailable' }
  }
  const manifestAsset = assets.get(manifestName)
  if (!manifestAsset || manifestAsset.size <= 0) {
    return { kind: 'not-ready' }
  }
  const credential = await resolveReleaseApiToken()
  if (!credential) {
    notePrivateReleaseAuthMissing(true)
    return { kind: 'unavailable' }
  }
  const location = await requestAssetDownloadLocation(
    manifestAsset.apiUrl,
    credential.token,
    signal
  )
  if (location.kind === 'direct') {
    return { kind: 'ok', manifestText: location.body.toString('utf8'), assets }
  }
  if (location.kind === 'not-found') {
    return { kind: 'not-ready' }
  }
  if (location.kind !== 'redirect') {
    return { kind: 'unavailable' }
  }
  const res = await getMainHttpClient().fetch(location.url, {
    signal: buildGitHubApiSignal(signal)
  })
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined)
    return { kind: 'not-ready' }
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    return { kind: 'unavailable' }
  }
  return { kind: 'ok', manifestText: await res.text(), assets }
}

export async function evaluateAuthenticatedManifest(
  manifestText: string,
  assets: ReadonlyMap<string, CachedReleaseAsset>,
  signal?: AbortSignal
): Promise<{
  readiness: 'ready' | 'not-ready' | 'unavailable'
  daemonProtocolVersion: number | null
}> {
  let parsed: unknown
  try {
    parsed = parse(manifestText, { maxAliasCount: 0, logLevel: 'silent' })
  } catch {
    return { readiness: 'not-ready', daemonProtocolVersion: null }
  }
  if (!isPlainRecord(parsed)) {
    return { readiness: 'not-ready', daemonProtocolVersion: null }
  }
  const names = new Set<string>()
  if (Array.isArray(parsed.files)) {
    for (const file of parsed.files) {
      if (!isPlainRecord(file)) {
        continue
      }
      const value = typeof file.url === 'string' ? file.url : file.path
      if (typeof value === 'string' && value.trim()) {
        names.add(value.trim())
      }
    }
  }
  if (typeof parsed.path === 'string' && parsed.path.trim()) {
    names.add(parsed.path.trim())
  }
  if (names.size === 0) {
    return { readiness: 'not-ready', daemonProtocolVersion: null }
  }
  let assetNames = [...names]
  if (process.platform === 'linux') {
    const pkg = await raceWithAbort(readLinuxPackageType(), signal)
    if (pkg === null || signal?.aborted) {
      return { readiness: 'unavailable', daemonProtocolVersion: null }
    }
    assetNames = filterLinuxManifestAssets(assetNames, pkg)
  }
  const daemonProtocolVersion = readManifestDaemonProtocolVersion(parsed)
  for (const rawName of assetNames) {
    const baseName = manifestAssetPathname(rawName).split('/').findLast(Boolean) ?? rawName
    const entry = assets.get(baseName)
    if (!entry || entry.size <= 0) {
      return { readiness: 'not-ready', daemonProtocolVersion }
    }
  }
  return { readiness: 'ready', daemonProtocolVersion }
}
