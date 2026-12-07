export const NATIVE_CHAT_REVIEW_LINK_MAX_LENGTH = 1024

export const NATIVE_CHAT_REVIEW_LINK_VERBS = ['launch', 'jump', 'panel'] as const
export type ReviewLinkVerb = (typeof NATIVE_CHAT_REVIEW_LINK_VERBS)[number]

export type ReviewLinkScheme = 'orca-review' | 'review'

export type ParsedReviewLink = {
  readonly uri: string
  readonly scheme: ReviewLinkScheme
  readonly verb: ReviewLinkVerb
  readonly params: Readonly<Record<string, string>>
  readonly project?: string
  readonly kind?: string
  readonly target?: string
  readonly stage?: string
  readonly asset?: string
  readonly commit?: string
  readonly build?: string
  readonly line?: number
  readonly camera?: readonly number[]
  readonly app?: string
  readonly provider?: string
}

const MAX_QUERY_PARAMS = 16
const MAX_KEY_LENGTH = 32
const MAX_VALUE_LENGTH = 512

const SCHEME_VERB_RE = /^(orca-review|review):\/\/([a-z]+)\/?(?:\?([^#]*))?$/i
const KEY_RE = /^[a-z][a-z0-9_-]{0,31}$/
const SLUG_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const KIND_VALUE_RE = /^[a-z][a-z0-9-]{0,63}$/
const COMMIT_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/
const BUILD_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const LINE_VALUE_RE = /^[1-9]\d{0,7}$/
const FLOAT_PART_RE = /^-?\d+(?:\.\d+)?$/
const SHELL_META_RE = /[;|&$`<>!\\]|\$\(|\$\{/
const RAW_URI_META_RE = /[;|$`<>!\\]|\$\(|\$\{|[&]{2}|[|]{2}/

const ALLOWED_VERBS = new Set<string>(NATIVE_CHAT_REVIEW_LINK_VERBS)
const ALLOWED_KEYS = new Set([
  'project',
  'kind',
  'target',
  'stage',
  'asset',
  'commit',
  'build',
  'line',
  'camera',
  'app',
  'provider'
])

function isPrintableAscii(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code >= 0x7f) {
      return false
    }
  }
  return true
}

function hasPathTraversalSegment(value: string): boolean {
  return value.replaceAll('\\', '/').split('/').includes('..')
}

function isSafeToken(value: string, allowLeadingDash = false): boolean {
  if (!value || value.length > MAX_VALUE_LENGTH || !isPrintableAscii(value)) {
    return false
  }
  if (SHELL_META_RE.test(value) || hasPathTraversalSegment(value)) {
    return false
  }
  if (!allowLeadingDash && value.startsWith('-')) {
    return false
  }
  return true
}

function parseCamera(raw: string): number[] | null {
  const parts = raw.split(',').map((part) => part.trim())
  if (parts.length !== 3 && parts.length !== 6) {
    return null
  }
  const coords: number[] = []
  for (const part of parts) {
    if (!FLOAT_PART_RE.test(part)) {
      return null
    }
    const parsed = Number(part)
    if (!Number.isFinite(parsed)) {
      return null
    }
    coords.push(parsed)
  }
  return coords
}

function decodeComponentStrict(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

function validateField(
  key: string,
  value: string,
  extras: { line?: number; camera?: number[] }
): boolean {
  if (!isSafeToken(value, key === 'camera')) {
    return false
  }
  switch (key) {
    case 'project':
    case 'stage':
    case 'app':
    case 'provider':
      return SLUG_VALUE_RE.test(value)
    case 'kind':
      return KIND_VALUE_RE.test(value)
    case 'commit':
      return COMMIT_VALUE_RE.test(value) && !value.includes('//') && !value.endsWith('/')
    case 'build':
      return BUILD_VALUE_RE.test(value)
    case 'line': {
      if (!LINE_VALUE_RE.test(value)) {
        return false
      }
      const line = Number(value)
      if (!Number.isSafeInteger(line) || line <= 0) {
        return false
      }
      extras.line = line
      return true
    }
    case 'camera': {
      const camera = parseCamera(value)
      if (!camera) {
        return false
      }
      extras.camera = camera
      return true
    }
    case 'target':
    case 'asset':
      return value.trim().length > 0 && !value.includes('\\')
    default:
      return false
  }
}

function parseQuery(
  rawQuery: string | undefined
): { params: Record<string, string>; line?: number; camera?: number[] } | null {
  if (rawQuery === undefined || rawQuery === '') {
    return { params: {} }
  }
  const entries = rawQuery.split('&')
  if (entries.length > MAX_QUERY_PARAMS) {
    return null
  }
  const params: Record<string, string> = {}
  const extras: { line?: number; camera?: number[] } = {}
  for (const entry of entries) {
    if (!entry) {
      return null
    }
    const eqIndex = entry.indexOf('=')
    if (eqIndex <= 0) {
      return null
    }
    const rawKey = entry.slice(0, eqIndex)
    const rawValue = entry.slice(eqIndex + 1)
    const key = decodeComponentStrict(rawKey)
    const value = decodeComponentStrict(rawValue)
    if (key === null || value === null || key.length > MAX_KEY_LENGTH || !KEY_RE.test(key)) {
      return null
    }
    if (!ALLOWED_KEYS.has(key) || Object.hasOwn(params, key)) {
      return null
    }
    if (!validateField(key, value, extras)) {
      return null
    }
    params[key] = value
  }
  return { params, ...extras }
}

/**
 * Parses and strictly validates an `orca-review://<verb>?...` (or `review://<verb>?...`) link.
 * Returns null for malformed, oversized, unknown, or unsafe targets.
 */
export function parseNativeChatReviewLink(raw: string | undefined): ParsedReviewLink | null {
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed.length > NATIVE_CHAT_REVIEW_LINK_MAX_LENGTH ||
    !isPrintableAscii(trimmed) ||
    RAW_URI_META_RE.test(trimmed)
  ) {
    return null
  }
  const match = SCHEME_VERB_RE.exec(trimmed)
  if (!match) {
    return null
  }
  const schemeRaw = match[1]?.toLowerCase()
  const verbRaw = match[2]?.toLowerCase()
  if (
    (schemeRaw !== 'orca-review' && schemeRaw !== 'review') ||
    !verbRaw ||
    !ALLOWED_VERBS.has(verbRaw)
  ) {
    return null
  }
  const parsedQuery = parseQuery(match[3])
  if (!parsedQuery) {
    return null
  }
  const verb = verbRaw as ReviewLinkVerb
  const { params, line, camera } = parsedQuery
  const canonicalSearch = new URLSearchParams(params).toString()
  const uri = canonicalSearch ? `orca-review://${verb}?${canonicalSearch}` : `orca-review://${verb}`

  return {
    uri,
    scheme: schemeRaw,
    verb,
    params,
    ...(params.project ? { project: params.project } : {}),
    ...(params.kind ? { kind: params.kind } : {}),
    ...(params.target ? { target: params.target } : {}),
    ...(params.stage ? { stage: params.stage } : {}),
    ...(params.asset ? { asset: params.asset } : {}),
    ...(params.commit ? { commit: params.commit } : {}),
    ...(params.build ? { build: params.build } : {}),
    ...(line === undefined ? {} : { line }),
    ...(camera ? { camera } : {}),
    ...(params.app ? { app: params.app } : {}),
    ...(params.provider ? { provider: params.provider } : {})
  }
}
