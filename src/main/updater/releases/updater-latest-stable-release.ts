import { PROTOCOL_VERSION } from '../../daemon/protocol/daemon-protocol-version'
import {
  MAIN_RELEASE_REPO,
  MAIN_RELEASE_REPO_URL,
  isNipcatStableVersion,
  normalizeTagToVersion
} from '../../../shared/updater/release-channel'
import { compareVersions, isPrereleaseVersion, isValidVersion } from './updater-fallback'
import {
  fetchAuthenticatedLatestStableTag,
  isRepoConfirmedPrivate,
  noteRepoRequiresPrivateAuth
} from './updater-github-private-releases'
import {
  getPlatformManifestStatus,
  requestReleaseHead,
  type PlatformManifestStatus
} from './updater-release-readiness'
import { raceWithAbort } from './updater-release-delay'
import { isHeldForDaemonProtocol } from './updater-daemon-protocol-hold'

const LATEST_RELEASE_URL = `${MAIN_RELEASE_REPO_URL}/releases/latest`
const LATEST_RELEASE_TAG_PREFIX = `/${MAIN_RELEASE_REPO}/releases/tag/`
let inFlightLatestReleaseTag: Promise<string | null> | null = null

async function resolveLatestStableTagName(signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) {
    return null
  }
  const existing = inFlightLatestReleaseTag
  if (existing) {
    return raceWithAbort(existing, signal)
  }
  const load = (async (): Promise<string | null> => {
    try {
      if (isRepoConfirmedPrivate(MAIN_RELEASE_REPO)) {
        return await fetchAuthenticatedLatestStableTag(MAIN_RELEASE_REPO, signal)
      }
      // Resolve only the release-page redirect; installer redirects continue on to signed storage URLs.
      const response = await requestReleaseHead(LATEST_RELEASE_URL, 'manual')
      if (
        response &&
        (response.statusCode === 401 || response.statusCode === 403 || response.statusCode === 404)
      ) {
        const authenticatedTag = await fetchAuthenticatedLatestStableTag(MAIN_RELEASE_REPO, signal)
        if (authenticatedTag) {
          noteRepoRequiresPrivateAuth(MAIN_RELEASE_REPO)
        }
        return authenticatedTag
      }
      if (!response?.redirectUrl || response.statusCode < 300 || response.statusCode >= 400) {
        return null
      }
      const target = new URL(response.redirectUrl, LATEST_RELEASE_URL)
      const rawTag = target.pathname.startsWith(LATEST_RELEASE_TAG_PREFIX)
        ? target.pathname.slice(LATEST_RELEASE_TAG_PREFIX.length)
        : ''
      if (target.origin !== 'https://github.com' || !rawTag || rawTag.includes('/')) {
        return null
      }
      const tag = decodeURIComponent(rawTag)
      const version = normalizeTagToVersion(tag)
      const disallowedPrerelease = isPrereleaseVersion(version) && !isNipcatStableVersion(version)
      return !isValidVersion(version) || disallowedPrerelease ? null : tag
    } catch {
      return null
    }
  })()
  inFlightLatestReleaseTag = load
  void load.finally(() => {
    if (inFlightLatestReleaseTag === load) {
      inFlightLatestReleaseTag = null
    }
  })
  return raceWithAbort(load, signal)
}

export type LatestStableReleaseTagResult = {
  tag: string | null
  /** The latest stable tag, held because it would downgrade the daemon protocol. */
  daemonProtocolHeldTag?: string
  /** The latest stable tag when it is newer than currentVersion but its asset is not ready. */
  notReadyTag?: string
}

export async function fetchLatestStableReleaseTag(
  currentVersion: string,
  runningDaemonProtocolVersion: number = PROTOCOL_VERSION,
  options: {
    probeTagReadiness?: (tag: string, signal?: AbortSignal) => Promise<PlatformManifestStatus>
    skipDaemonProtocolHold?: boolean
    signal?: AbortSignal
  } = {}
): Promise<LatestStableReleaseTagResult> {
  if (options.signal?.aborted) {
    return { tag: null }
  }
  try {
    const tag = await resolveLatestStableTagName(options.signal)
    if (!tag) {
      return { tag: null }
    }
    const version = normalizeTagToVersion(tag)
    const manifest = await (options.probeTagReadiness ?? getPlatformManifestStatus)(
      tag,
      options.signal
    )
    if (manifest.readiness !== 'ready') {
      return manifest.readiness === 'not-ready' && compareVersions(version, currentVersion) > 0
        ? { tag: null, notReadyTag: tag }
        : { tag: null }
    }
    return !options.skipDaemonProtocolHold &&
      isHeldForDaemonProtocol(currentVersion, runningDaemonProtocolVersion, version, manifest)
      ? { tag: null, daemonProtocolHeldTag: tag }
      : { tag }
  } catch {
    return { tag: null }
  }
}
