import { getMainHttpClient } from '../../network/http-client'
import {
  MAIN_RELEASE_REPO,
  isNipcatStableVersion,
  normalizeTagToVersion
} from '#shared/updater/release-channel'
import { compareVersions, isPrereleaseVersion, isValidVersion } from './updater-fallback'
import { rejectReleaseApiToken, resolveReleaseApiToken } from './updater-release-api-token'
import type { DatedReleaseTag } from './updater-release-delay'

export const GITHUB_API_VERSION = '2022-11-28'
export const GITHUB_API_TIMEOUT_MS = 8_000
const RELEASE_CACHE_TTL_MS = 60_000
const RELEASE_CACHE_MAX_ENTRIES = 64

export type CachedReleaseAsset = {
  id: number
  name: string
  apiUrl: string
  size: number
}

type CachedReleaseRecord = {
  tag: string
  version: string
  prerelease: boolean
  releasedAt: number | null
  assets: Map<string, CachedReleaseAsset>
  expiresAt: number
}

const releaseCache = new Map<string, CachedReleaseRecord>()
const privateRepoConfirmed = new Set<string>()
let lastAuthMissing = false

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function githubAuthRequiredForUpdatesMessage(repo: string = MAIN_RELEASE_REPO): string {
  return `Sign in with GitHub CLI (\`gh auth login\`) to check and download updates from ${repo}.`
}

export function wasPrivateReleaseAuthMissing(): boolean {
  return lastAuthMissing
}

export function notePrivateReleaseAuthMissing(missing: boolean): void {
  lastAuthMissing = missing
}

export function noteRepoRequiresPrivateAuth(repo: string): void {
  privateRepoConfirmed.add(repo)
}

export function isRepoConfirmedPrivate(repo: string): boolean {
  return privateRepoConfirmed.has(repo)
}

function pruneReleaseCache(now: number): void {
  for (const [key, entry] of releaseCache) {
    if (entry.expiresAt <= now) {
      releaseCache.delete(key)
    }
  }
  while (releaseCache.size > RELEASE_CACHE_MAX_ENTRIES) {
    const oldest = releaseCache.keys().next().value
    if (oldest === undefined) {
      break
    }
    releaseCache.delete(oldest)
  }
}

function parseReleaseObject(repo: string, entry: unknown, now: number): CachedReleaseRecord | null {
  if (!isPlainRecord(entry) || entry.draft === true || typeof entry.tag_name !== 'string') {
    return null
  }
  const tag = entry.tag_name.trim()
  const version = normalizeTagToVersion(tag)
  if (!tag || !isValidVersion(version)) {
    return null
  }
  const rawDate =
    typeof entry.published_at === 'string'
      ? entry.published_at
      : typeof entry.created_at === 'string'
        ? entry.created_at
        : ''
  const parsedTime = rawDate ? Date.parse(rawDate) : Number.NaN
  const assets = new Map<string, CachedReleaseAsset>()
  if (Array.isArray(entry.assets)) {
    for (const asset of entry.assets) {
      if (!isPlainRecord(asset)) {
        continue
      }
      const name = typeof asset.name === 'string' ? asset.name.trim() : ''
      const id = typeof asset.id === 'number' && Number.isInteger(asset.id) ? asset.id : null
      const size = typeof asset.size === 'number' && Number.isFinite(asset.size) ? asset.size : 0
      const apiUrl =
        typeof asset.url === 'string' && asset.url.startsWith('https://')
          ? asset.url
          : id !== null
            ? `https://api.github.com/repos/${repo}/releases/assets/${id}`
            : ''
      if (name && id !== null && apiUrl) {
        assets.set(name, { id, name, apiUrl, size })
      }
    }
  }
  const record: CachedReleaseRecord = {
    tag,
    version,
    prerelease: entry.prerelease === true,
    releasedAt: Number.isNaN(parsedTime) ? null : parsedTime,
    assets,
    expiresAt: now + RELEASE_CACHE_TTL_MS
  }
  pruneReleaseCache(now)
  releaseCache.set(`${repo}\0${tag}`, record)
  return record
}

export function buildGitHubApiSignal(signal?: AbortSignal): AbortSignal {
  return signal
    ? AbortSignal.any([AbortSignal.timeout(GITHUB_API_TIMEOUT_MS), signal])
    : AbortSignal.timeout(GITHUB_API_TIMEOUT_MS)
}

async function fetchGitHubApiJson(
  url: string,
  token: string,
  signal?: AbortSignal
): Promise<{ status: number; payload: unknown }> {
  const http = getMainHttpClient()
  if (typeof http.fetch !== 'function') {
    return { status: 0, payload: null }
  }
  const res = await http.fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    },
    signal: buildGitHubApiSignal(signal)
  })
  if (res.status === 401) {
    await res.body?.cancel().catch(() => undefined)
    rejectReleaseApiToken()
    notePrivateReleaseAuthMissing(true)
    return { status: 401, payload: null }
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    return { status: res.status, payload: null }
  }
  notePrivateReleaseAuthMissing(false)
  return { status: res.status, payload: await res.json() }
}

export async function fetchAuthenticatedReleaseFeedTags(
  repo: string = MAIN_RELEASE_REPO,
  signal?: AbortSignal
): Promise<DatedReleaseTag[] | null> {
  const credential = await resolveReleaseApiToken()
  if (!credential) {
    notePrivateReleaseAuthMissing(true)
    return null
  }
  const { status, payload } = await fetchGitHubApiJson(
    `https://api.github.com/repos/${repo}/releases?per_page=30`,
    credential.token,
    signal
  )
  if (status !== 200 || !Array.isArray(payload)) {
    return null
  }
  noteRepoRequiresPrivateAuth(repo)
  const now = Date.now()
  const tags: DatedReleaseTag[] = []
  for (const item of payload) {
    const parsed = parseReleaseObject(repo, item, now)
    if (parsed) {
      tags.push({ tag: parsed.tag, version: parsed.version, releasedAt: parsed.releasedAt })
    }
  }
  tags.sort((left, right) => compareVersions(right.version, left.version))
  return tags
}

export async function fetchAuthenticatedLatestStableTag(
  repo: string = MAIN_RELEASE_REPO,
  signal?: AbortSignal
): Promise<string | null> {
  const tags = await fetchAuthenticatedReleaseFeedTags(repo, signal)
  if (!tags) {
    return null
  }
  const stable = tags.find(
    ({ version }) => !isPrereleaseVersion(version) || isNipcatStableVersion(version)
  )
  return stable?.tag ?? null
}

export async function fetchAuthenticatedReleaseAssets(
  repo: string,
  tag: string,
  signal?: AbortSignal
): Promise<ReadonlyMap<string, CachedReleaseAsset> | 'not-found' | 'unavailable'> {
  const now = Date.now()
  const cached = releaseCache.get(`${repo}\0${tag}`)
  if (cached && cached.expiresAt > now) {
    return cached.assets
  }
  const credential = await resolveReleaseApiToken()
  if (!credential) {
    notePrivateReleaseAuthMissing(true)
    return 'unavailable'
  }
  const { status, payload } = await fetchGitHubApiJson(
    `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`,
    credential.token,
    signal
  )
  if (status === 404) {
    return 'not-found'
  }
  if (status !== 200) {
    return 'unavailable'
  }
  noteRepoRequiresPrivateAuth(repo)
  const record = parseReleaseObject(repo, payload, now)
  return record ? record.assets : 'not-found'
}

/** @internal */
export function _resetPrivateReleaseState(): void {
  releaseCache.clear()
  privateRepoConfirmed.clear()
  lastAuthMissing = false
}
