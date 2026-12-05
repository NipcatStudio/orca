export type WorktreeCreatorMode = 'default' | 'custom' | 'windows-refs-cow' | 'auto'
export type MaterializationMode = 'checkout-base' | 'snapshot-source'

export type WorktreeCreationProgress = {
  operationId: string
  stage: string
  message?: string
  files?: number
  bytes?: number
}

export type CustomWorktreeCreatorConfig = {
  command: string[]
  timeoutMs?: number
  idleTimeoutMs?: number
  env?: Record<string, string>
  supportsDryRun?: boolean
  materializationMode?: MaterializationMode
  description?: string
}

export type RepoWorktreeCreatorSettings = {
  mode: WorktreeCreatorMode
  custom?: CustomWorktreeCreatorConfig
  approvedYamlCreatorFingerprint?: string
}

export const DEFAULT_CREATOR_TIMEOUT_MS = 30 * 60_000
export const MAX_CREATOR_TIMEOUT_MS = 2 * 60 * 60_000

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid worktree creator configuration')
  }
  return Object.fromEntries(Object.entries(value))
}

export function normalizeCustomWorktreeCreator(value: unknown): CustomWorktreeCreatorConfig {
  const raw = record(value)
  const allowed = new Set([
    'command',
    'timeoutMs',
    'idleTimeoutMs',
    'env',
    'supportsDryRun',
    'materializationMode',
    'description'
  ])
  if (Object.keys(raw).some((key) => !allowed.has(key))) {
    throw new Error('Unknown worktree creator field')
  }
  if (
    !Array.isArray(raw.command) ||
    raw.command.length === 0 ||
    raw.command.length > 128 ||
    raw.command.some(
      (arg) => typeof arg !== 'string' || !arg.trim() || arg.length > 8192 || arg.includes('\0')
    )
  ) {
    throw new Error('Creator command must be a nonempty argv array (maximum 128 arguments)')
  }
  const config: CustomWorktreeCreatorConfig = { command: [...raw.command] }
  for (const key of ['timeoutMs', 'idleTimeoutMs'] as const) {
    const number = raw[key]
    if (number !== undefined) {
      if (
        typeof number !== 'number' ||
        !Number.isSafeInteger(number) ||
        number < 1 ||
        number > MAX_CREATOR_TIMEOUT_MS
      ) {
        throw new Error(`Invalid creator ${key}`)
      }
      config[key] = number
    }
  }
  if (raw.env !== undefined) {
    const env = record(raw.env)
    if (Object.keys(env).length > 128) {
      throw new Error('Too many creator environment variables')
    }
    config.env = {}
    for (const key of Object.keys(env).sort()) {
      const value = env[key]
      if (
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
        key.toUpperCase().startsWith('ORCA_') ||
        key.length > 256 ||
        typeof value !== 'string' ||
        value.length > 8192 ||
        value.includes('\0')
      ) {
        throw new Error('Invalid creator environment variable')
      }
      Object.defineProperty(config.env, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true
      })
    }
  }
  if (raw.supportsDryRun !== undefined) {
    if (typeof raw.supportsDryRun !== 'boolean') {
      throw new Error('Invalid creator supportsDryRun')
    }
    config.supportsDryRun = raw.supportsDryRun
  }
  if (raw.materializationMode !== undefined) {
    if (
      raw.materializationMode !== 'checkout-base' &&
      raw.materializationMode !== 'snapshot-source'
    ) {
      throw new Error('Invalid creator materializationMode')
    }
    config.materializationMode = raw.materializationMode
  }
  if (raw.description !== undefined) {
    if (
      typeof raw.description !== 'string' ||
      raw.description.length > 4096 ||
      raw.description.includes('\0')
    ) {
      throw new Error('Invalid creator description')
    }
    config.description = raw.description.trim()
  }
  return config
}

export function normalizeRepoWorktreeCreator(
  value: unknown
): RepoWorktreeCreatorSettings | undefined {
  if (value === undefined) {
    return undefined
  }
  const raw = record(value)
  if (
    Object.keys(raw).some(
      (key) => !['mode', 'custom', 'approvedYamlCreatorFingerprint'].includes(key)
    )
  ) {
    throw new Error('Unknown worktree creator settings field')
  }
  if (
    raw.mode !== 'default' &&
    raw.mode !== 'custom' &&
    raw.mode !== 'windows-refs-cow' &&
    raw.mode !== 'auto'
  ) {
    throw new Error('Invalid worktree creator mode')
  }
  const result: RepoWorktreeCreatorSettings = { mode: raw.mode }
  if (raw.custom !== undefined) {
    result.custom = normalizeCustomWorktreeCreator(raw.custom)
  }
  if (raw.approvedYamlCreatorFingerprint !== undefined) {
    if (
      typeof raw.approvedYamlCreatorFingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(raw.approvedYamlCreatorFingerprint)
    ) {
      throw new Error('Invalid creator approval fingerprint')
    }
    result.approvedYamlCreatorFingerprint = raw.approvedYamlCreatorFingerprint
  }
  return result
}

export function normalizePersistedWorktreeCreator(
  value: unknown
): RepoWorktreeCreatorSettings | undefined {
  try {
    return normalizeRepoWorktreeCreator(value)
  } catch {
    // Keep corrupted settings fail-closed without preventing other repositories from loading.
    return { mode: 'custom' }
  }
}
