import { ghExecFileWithScopeAsync } from '../../git/command-runner/hosted-cli/gh-exec-file'
import { ghRateLimitScopeKey } from '../../git/command-runner/hosted-cli/gh-rate-limit-breaker'

// Use native GitHub login (`gh auth token` or ambient GH_TOKEN/GITHUB_TOKEN) to authenticate private NipcatStudio releases.

const TOKEN_RESOLVE_TIMEOUT_MS = 5_000
const POSITIVE_TOKEN_TTL_MS = 5 * 60_000
// Keep negative TTL brief so running `gh auth login` recovers quickly even without a manual cache reset.
const NEGATIVE_TOKEN_TTL_MS = 15_000
const NATIVE_ENV_SCOPE = ghRateLimitScopeKey('native', 'github.com')

export type ReleaseApiToken = { token: string; rateLimitScope: string }
type TokenCacheEntry = { token: ReleaseApiToken | null; expiresAt: number }

let cached: TokenCacheEntry | null = null
let inFlight: Promise<ReleaseApiToken | null> | null = null
let rejectedEnvToken: { value: string; expiresAt: number } | null = null
let generation = 0

function readEnvTokenFallback(now: number): ReleaseApiToken | null {
  const raw = (process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '').trim()
  if (!raw) {
    return null
  }
  if (rejectedEnvToken && rejectedEnvToken.value === raw && rejectedEnvToken.expiresAt > now) {
    return null
  }
  return { token: raw, rateLimitScope: NATIVE_ENV_SCOPE }
}

async function readGhToken(now: number): Promise<ReleaseApiToken | null> {
  try {
    const { stdout, rateLimitScope } = await ghExecFileWithScopeAsync(
      ['auth', 'token', '--hostname', 'github.com'],
      {
        timeout: TOKEN_RESOLVE_TIMEOUT_MS,
        idempotent: false
      }
    )
    const token = stdout.replace(/\r?\n/g, '').trim()
    if (token) {
      return { token, rateLimitScope }
    }
  } catch {
    // Fall back to ambient GH_TOKEN / GITHUB_TOKEN if `gh` is unavailable or signed out.
  }
  return readEnvTokenFallback(now)
}

export async function resolveReleaseApiToken(
  now: number = Date.now(),
  options?: { forceRefresh?: boolean }
): Promise<ReleaseApiToken | null> {
  if (options?.forceRefresh && cached?.token === null) {
    cached = null
  }
  if (cached && cached.expiresAt > now) {
    return cached.token
  }
  if (inFlight) {
    return inFlight
  }
  const readGeneration = generation
  inFlight = readGhToken(now)
    .then((token) => {
      // A rejection during this read must not resurrect the refused keyring token.
      if (generation !== readGeneration) {
        return null
      }
      const ttl = token ? POSITIVE_TOKEN_TTL_MS : NEGATIVE_TOKEN_TTL_MS
      cached = { token, expiresAt: now + ttl }
      return token
    })
    .finally(() => {
      inFlight = null
    })
  return inFlight
}

/** Drop a cached missing-login entry before user-initiated checks so a fresh `gh auth login` works immediately. */
export function clearReleaseApiTokenNegativeCache(): void {
  if (cached && cached.token === null) {
    cached = null
  }
}

/** Cache rejection for a TTL rather than re-reading a stale keyring token on every load. */
export function rejectReleaseApiToken(now: number = Date.now()): void {
  const envRaw = (process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '').trim()
  if (envRaw && cached?.token?.token === envRaw) {
    rejectedEnvToken = { value: envRaw, expiresAt: now + POSITIVE_TOKEN_TTL_MS }
  }
  generation += 1
  cached = { token: null, expiresAt: now + POSITIVE_TOKEN_TTL_MS }
}

/** @internal — test-only */
export function _resetReleaseApiTokenCache(): void {
  generation += 1
  cached = null
  inFlight = null
  rejectedEnvToken = null
}
