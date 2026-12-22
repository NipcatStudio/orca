import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import { normalizeWebPlayUrl } from './badge-parsing'
import type { ReviewBuildEntry, ReviewManifestSummary, ReviewStageEntry } from './protocol'

export type TrustedManifestRecord = Record<string, string>

export async function isPathContainedInRoot(
  rootPath: string,
  candidatePath: string
): Promise<string | null> {
  try {
    const [rootReal, candidateReal] = await Promise.all([
      realpath(resolve(rootPath)),
      realpath(resolve(candidatePath))
    ])
    const rootNorm = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal
    const candidateNorm = process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal
    if (candidateNorm === rootNorm || candidateNorm.startsWith(rootNorm + sep)) {
      return candidateReal
    }
    return null
  } catch {
    return null
  }
}

export async function resolveContainedWorkspacePath(
  workspacePath: string,
  relPath: unknown
): Promise<string | undefined> {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    return undefined
  }
  const normalized = relPath.trim()
  if (normalized.replaceAll('\\', '/').split('/').includes('..')) {
    return undefined
  }
  const candidate = resolve(workspacePath, normalized)
  const contained = await isPathContainedInRoot(workspacePath, candidate)
  return contained ?? undefined
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parseStages(rawStages: unknown): ReviewStageEntry[] {
  const root = asRecord(rawStages)
  const stagesObj = asRecord(root?.stages)
  if (!stagesObj) {
    return []
  }
  const entries: ReviewStageEntry[] = []
  for (const [id, raw] of Object.entries(stagesObj)) {
    const item = asRecord(raw)
    if (!item || typeof item.kind !== 'string') {
      continue
    }
    const webPlayUrl = normalizeWebPlayUrl(
      item.web_play_url ?? item.webPlayUrl ?? item.preview_url ?? item.previewUrl
    )
    entries.push({
      id,
      kind: item.kind,
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
      ...(typeof item.level === 'string' ? { level: item.level } : {}),
      ...(typeof item.requires_pie === 'boolean' ? { requiresPie: item.requires_pie } : {}),
      ...(webPlayUrl ? { webPlayUrl } : {})
    })
  }
  return entries
}

async function readTextIfPresent(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8')
  } catch {
    return null
  }
}

export function computeManifestTrustHash(manifestText: string, stagesText: string | null): string {
  return createHash('sha256')
    .update(JSON.stringify({ manifestText, stagesText: stagesText ?? '' }))
    .digest('hex')
}

export function isManifestTrusted(
  manifest: Pick<ReviewManifestSummary, 'workspacePath' | 'contentHash'>,
  trustedRecords: TrustedManifestRecord
): boolean {
  const savedHash = trustedRecords[manifest.workspacePath]
  return typeof savedHash === 'string' && savedHash === manifest.contentHash
}

export function approveManifestRecord(
  trustedRecords: TrustedManifestRecord,
  workspacePath: string,
  contentHash: string
): TrustedManifestRecord {
  return { ...trustedRecords, [workspacePath]: contentHash }
}

export function revokeManifestRecord(
  trustedRecords: TrustedManifestRecord,
  workspacePath: string
): TrustedManifestRecord {
  const next = { ...trustedRecords }
  delete next[workspacePath]
  return next
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

export async function discoverWorkspaceManifest(
  workspacePath: string,
  trustedRecords: TrustedManifestRecord
): Promise<ReviewManifestSummary | null> {
  const deliveryPath = join(workspacePath, '.delivery', 'project.json')
  const fallbackPath = join(workspacePath, '.orca', 'review-viewer.json')

  let manifestPath = deliveryPath
  let source: 'delivery' | 'orca-fallback' = 'delivery'
  let manifestText = await readTextIfPresent(deliveryPath)

  if (manifestText === null) {
    manifestText = await readTextIfPresent(fallbackPath)
    if (manifestText === null) {
      return null
    }
    manifestPath = fallbackPath
    source = 'orca-fallback'
  }

  let parsedRaw: unknown
  try {
    parsedRaw = JSON.parse(manifestText)
  } catch {
    return null
  }
  const manifestObj = asRecord(parsedRaw)
  if (!manifestObj) {
    return null
  }

  const stagesRel =
    typeof manifestObj.stages_file === 'string'
      ? manifestObj.stages_file
      : '.delivery/review_stages.json'
  const containedStagesPath = await resolveContainedWorkspacePath(workspacePath, stagesRel)
  const stagesText = containedStagesPath ? await readTextIfPresent(containedStagesPath) : null
  let stages: ReviewStageEntry[] = []
  if (stagesText !== null) {
    try {
      stages = parseStages(JSON.parse(stagesText))
    } catch {
      stages = []
    }
  }

  const adaptersObj = asRecord(manifestObj.adapters)
  const versionStatusAdapter = await resolveContainedWorkspacePath(
    workspacePath,
    adaptersObj?.version_status
  )
  const reviewJumpAdapter = await resolveContainedWorkspacePath(
    workspacePath,
    adaptersObj?.review_jump
  )

  const bridgeObj = asRecord(manifestObj.bridge)
  const bridge =
    bridgeObj && typeof bridgeObj.host === 'string' && typeof bridgeObj.port === 'number'
      ? { host: bridgeObj.host, port: bridgeObj.port }
      : undefined

  const buildsDirsRaw = stringList(manifestObj.builds_dirs ?? manifestObj.buildsDirs)
  const buildsDirs = buildsDirsRaw.map((dir) => resolve(workspacePath, dir))
  const httpProviderUrl =
    typeof manifestObj.http_provider_url === 'string'
      ? manifestObj.http_provider_url
      : typeof manifestObj.httpProviderUrl === 'string'
        ? manifestObj.httpProviderUrl
        : undefined
  const webPlayUrl = normalizeWebPlayUrl(
    manifestObj.web_play_url ??
      manifestObj.webPlayUrl ??
      manifestObj.preview_url ??
      manifestObj.previewUrl
  )

  const contentHash = computeManifestTrustHash(manifestText, stagesText)
  const previouslyTrustedHash = trustedRecords[workspacePath] ?? null
  const trusted = previouslyTrustedHash === contentHash

  return {
    workspacePath,
    manifestPath,
    source,
    contentHash,
    trusted,
    previouslyTrustedHash,
    projectId:
      typeof manifestObj.project_id === 'string' && manifestObj.project_id.trim()
        ? manifestObj.project_id.trim()
        : basename(workspacePath),
    engine: typeof manifestObj.engine === 'string' ? manifestObj.engine : 'generic',
    stages,
    adapters: {
      ...(versionStatusAdapter ? { versionStatus: versionStatusAdapter } : {}),
      ...(reviewJumpAdapter ? { reviewJump: reviewJumpAdapter } : {})
    },
    ...(bridge ? { bridge } : {}),
    buildsDirs,
    ...(httpProviderUrl ? { httpProviderUrl } : {}),
    ...(webPlayUrl ? { webPlayUrl } : {})
  }
}

export function matchReviewManifest(
  manifests: readonly ReviewManifestSummary[],
  activeWorkspacePath: string | null,
  projectId?: string
): ReviewManifestSummary | undefined {
  return (
    (projectId ? manifests.find((m) => m.projectId === projectId) : undefined) ??
    manifests.find((m) => m.workspacePath === activeWorkspacePath) ??
    manifests[0]
  )
}

export function synthesizeManifestWebBuilds(
  manifests: readonly ReviewManifestSummary[],
  existingBuilds: readonly ReviewBuildEntry[]
): ReviewBuildEntry[] {
  return manifests
    .filter(
      (m): m is ReviewManifestSummary & { webPlayUrl: string } =>
        Boolean(m.webPlayUrl) &&
        !existingBuilds.some((b) => b.projectId === m.projectId && b.webPlayUrl === m.webPlayUrl)
    )
    .map((m) => ({
      id: `web:${m.projectId}`,
      appName: `${m.projectId} Web Preview`,
      projectId: m.projectId,
      buildNumber: 'web',
      version: m.engine,
      webPlayUrl: m.webPlayUrl,
      updatedAt: Date.now(),
      provider: 'web',
      running: false,
      trackedByViewer: false
    }))
}
