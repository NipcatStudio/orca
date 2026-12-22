import type {
  CommitBadge,
  ProviderErrorCode,
  ReviewActionFeedback,
  ReviewManifestSummary,
  RuntimeFreshnessState
} from './protocol'

export function asJsonRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function parseCommitBadges(raw: unknown): CommitBadge[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined
  }
  const badges: CommitBadge[] = []
  for (const item of raw) {
    const obj = asJsonRecord(item)
    if (!obj || typeof obj.name !== 'string' || typeof obj.state !== 'string') {
      continue
    }
    if (
      obj.state === 'starting' ||
      obj.state === 'success' ||
      obj.state === 'warning' ||
      obj.state === 'failure' ||
      obj.state === 'skipped'
    ) {
      badges.push({
        name: obj.name,
        state: obj.state,
        ...(typeof obj.url === 'string' ? { url: obj.url } : {})
      })
    }
  }
  return badges.length > 0 ? badges : undefined
}

export function mapProviderErrorCode(rawCode: unknown, httpStatus?: number): ProviderErrorCode {
  if (typeof rawCode === 'string') {
    const upper = rawCode.toUpperCase()
    if (upper === 'BUSY' || upper.includes('BUSY')) {
      return 'BUSY'
    }
    if (upper === 'VERSION_MISMATCH') {
      return 'VERSION_MISMATCH'
    }
    if (upper === 'DIRTY_ASSETS' || upper === 'EDITOR_DIRTY_ASSETS') {
      return 'DIRTY_ASSETS'
    }
    if (upper === 'EDITOR_OFFLINE' || upper === 'OFFLINE') {
      return 'OFFLINE'
    }
    if (upper === 'INVALID_TARGET') {
      return 'INVALID_TARGET'
    }
  }
  if (httpStatus === 423 || httpStatus === 409) {
    return 'BUSY'
  }
  if (httpStatus === 412) {
    return 'VERSION_MISMATCH'
  }
  if (httpStatus === 503) {
    return 'OFFLINE'
  }
  return 'UNKNOWN'
}

export function parseRuntimeFreshness(value: unknown): RuntimeFreshnessState {
  return value === 'fresh' ||
    value === 'loaded_stale_binary' ||
    value === 'offline' ||
    value === 'wrong_workspace'
    ? value
    : 'unknown'
}

function hasWhitespaceOrControl(value: string): boolean {
  if (/\s/.test(value)) {
    return true
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {
      return true
    }
  }
  return false
}

/** Validates an http(s) web preview URL, rejecting javascript:, file:, data:, or control chars. */
export function normalizeWebPlayUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048 || hasWhitespaceOrControl(trimmed)) {
    return undefined
  }
  try {
    const url = new URL(trimmed)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : undefined
  } catch {
    return undefined
  }
}

export function failFeedback(
  code: ProviderErrorCode,
  message: string,
  extra?: Partial<ReviewActionFeedback>
): ReviewActionFeedback {
  return { ok: false, status: 'error', code, message, timestamp: Date.now(), ...extra }
}

export function trustRequiredFeedback(
  manifest: ReviewManifestSummary,
  action: string,
  extra?: Partial<ReviewActionFeedback>
): ReviewActionFeedback {
  return {
    ...failFeedback(
      'TRUST_REQUIRED',
      `Approve manifest trust for ${manifest.projectId} before ${action}.`,
      { workspacePath: manifest.workspacePath, ...extra }
    ),
    status: 'trust_required'
  }
}
