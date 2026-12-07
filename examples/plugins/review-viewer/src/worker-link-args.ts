import type { OrcaWorkerApi } from 'orca/worker'
import type { TrustedManifestRecord } from './manifest-trust'
import type { ReviewBuildEntry, ReviewLinkPayload, ReviewViewerSettings } from './protocol'

export const TRUSTED_MANIFESTS_STORAGE_KEY = 'trustedManifests'

export function parseBuildsDirs(raw: unknown): string[] {
  if (typeof raw !== 'string') {
    return []
  }
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

export async function readWorkerSettings(orca: OrcaWorkerApi): Promise<ReviewViewerSettings> {
  const raw = await orca.settings.get()
  const mode = raw.providerMode
  return {
    buildsDirs: parseBuildsDirs(raw.buildsDirs),
    httpProviderUrl: typeof raw.httpProviderUrl === 'string' ? raw.httpProviderUrl.trim() : '',
    httpTokenPath: typeof raw.httpTokenPath === 'string' ? raw.httpTokenPath.trim() : '',
    defaultProject: typeof raw.defaultProject === 'string' ? raw.defaultProject.trim() : '',
    providerMode: mode === 'cli' || mode === 'http' ? mode : 'auto'
  }
}

export async function readTrustedManifests(orca: OrcaWorkerApi): Promise<TrustedManifestRecord> {
  const value = await orca.storage.get(TRUSTED_MANIFESTS_STORAGE_KEY)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }
  const out: TrustedManifestRecord = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      out[key] = entry
    }
  }
  return out
}

export function asReviewLinkPayload(raw: unknown): ReviewLinkPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const rec = raw as Record<string, unknown>
  if (typeof rec.uri !== 'string' || typeof rec.verb !== 'string') {
    return null
  }
  if (rec.verb !== 'launch' && rec.verb !== 'jump' && rec.verb !== 'panel') {
    return null
  }
  const params: Record<string, string> = {}
  if (rec.params && typeof rec.params === 'object' && !Array.isArray(rec.params)) {
    for (const [key, val] of Object.entries(rec.params)) {
      if (typeof val === 'string') {
        params[key] = val
      }
    }
  }
  return {
    uri: rec.uri,
    verb: rec.verb,
    params,
    ...(typeof rec.project === 'string' ? { project: rec.project } : {}),
    ...(typeof rec.kind === 'string' ? { kind: rec.kind } : {}),
    ...(typeof rec.target === 'string' ? { target: rec.target } : {}),
    ...(typeof rec.stage === 'string' ? { stage: rec.stage } : {}),
    ...(typeof rec.asset === 'string' ? { asset: rec.asset } : {}),
    ...(typeof rec.commit === 'string' ? { commit: rec.commit } : {}),
    ...(typeof rec.build === 'string' ? { build: rec.build } : {}),
    ...(typeof rec.line === 'number' ? { line: rec.line } : {}),
    ...(Array.isArray(rec.camera)
      ? { camera: rec.camera.filter((n): n is number => typeof n === 'number') }
      : {}),
    ...(typeof rec.app === 'string' ? { app: rec.app } : {}),
    ...(typeof rec.provider === 'string' ? { provider: rec.provider } : {}),
    ...(typeof rec.workspaceId === 'string' ? { workspaceId: rec.workspaceId } : {})
  }
}

export function matchBuildForLink(
  builds: readonly ReviewBuildEntry[],
  link: ReviewLinkPayload
): ReviewBuildEntry | undefined {
  return builds.find((build) => {
    if (link.build && build.buildNumber !== link.build && build.id !== link.build) {
      return false
    }
    if (link.app && !build.appName.toLowerCase().includes(link.app.toLowerCase())) {
      return false
    }
    if (link.project && build.projectId !== link.project) {
      return false
    }
    if (link.commit && !build.commit?.startsWith(link.commit)) {
      return false
    }
    return true
  })
}
