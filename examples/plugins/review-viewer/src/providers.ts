import { failFeedback, trustRequiredFeedback } from './badge-parsing'
import {
  defaultExecFileRunner,
  openExternalUrl,
  runReviewJumpAdapter,
  runVersionStatusAdapter,
  type ExecFileRunner
} from './cli-adapters'
import {
  defaultSpawnRunner,
  discoverLocalBuilds,
  launchLocalBuild,
  openBuildFolder,
  TrackedProcessRegistry,
  type SpawnRunner
} from './cli-provider'
import { defaultRunGit, evaluateCommitInclusion, type GitRunner } from './git-status'
import { HttpReviewProvider, normalizeHttpBaseUrl, type FetchLike } from './http-provider'
import { matchReviewManifest, synthesizeManifestWebBuilds } from './manifest-trust'
import type {
  CommitInclusionResult,
  ReviewActionFeedback,
  ReviewBuildEntry,
  ReviewManifestSummary,
  ReviewProviderHealth,
  ReviewViewerSettings
} from './protocol'

export type ReviewProviderClientDeps = {
  settings: ReviewViewerSettings
  manifests: readonly ReviewManifestSummary[]
  activeWorkspacePath: string | null
  tracker: TrackedProcessRegistry
  fetchImpl?: FetchLike
  execRunner?: ExecFileRunner
  spawnRunner?: SpawnRunner
  runGit?: GitRunner
}

function resolveHttpProvider(
  settings: ReviewViewerSettings,
  manifests: readonly ReviewManifestSummary[],
  fetchImpl?: FetchLike
): HttpReviewProvider | null {
  if (settings.providerMode === 'cli') {
    return null
  }
  const url =
    settings.httpProviderUrl.trim() ||
    manifests.find((m) => m.httpProviderUrl)?.httpProviderUrl ||
    ''
  return url && normalizeHttpBaseUrl(url)
    ? new HttpReviewProvider({ baseUrl: url, tokenPath: settings.httpTokenPath, fetchImpl })
    : null
}

export function createReviewProviderClient(deps: ReviewProviderClientDeps) {
  const execRunner = deps.execRunner ?? defaultExecFileRunner
  const spawnRunner = deps.spawnRunner ?? defaultSpawnRunner
  const runGit = deps.runGit ?? defaultRunGit
  const httpProvider = resolveHttpProvider(deps.settings, deps.manifests, deps.fetchImpl)
  const allowedBuildDirs = [
    ...new Set(
      [...deps.settings.buildsDirs, ...deps.manifests.flatMap((m) => m.buildsDirs)]
        .map((dir) => dir.trim())
        .filter(Boolean)
    )
  ]
  const allowedOpenRoots = [
    ...new Set([...allowedBuildDirs, ...deps.manifests.map((m) => m.workspacePath)])
  ]

  async function status(input: {
    project?: string
    commit: string
    manifest?: ReviewManifestSummary
  }): Promise<CommitInclusionResult> {
    const manifest =
      input.manifest ?? matchReviewManifest(deps.manifests, deps.activeWorkspacePath, input.project)
    const repoPath = manifest?.workspacePath ?? deps.activeWorkspacePath
    let inclusion: CommitInclusionResult = repoPath
      ? await evaluateCommitInclusion({ repoPath, targetCommit: input.commit, runGit })
      : {
          state: 'unknown',
          targetCommit: input.commit,
          headCommit: null,
          branch: null,
          touchedFiles: [],
          supersedingCommits: [],
          detail: 'No active repository workspace.'
        }
    if (httpProvider && deps.settings.providerMode !== 'cli') {
      const remote = await httpProvider.status({
        project: input.project ?? manifest?.projectId,
        commit: input.commit
      })
      if (remote.ok) {
        inclusion = {
          ...inclusion,
          ...(remote.runtimeFreshness ? { runtimeFreshness: remote.runtimeFreshness } : {}),
          ...(remote.safeCommit ? { safeCommit: remote.safeCommit } : {}),
          ...(remote.badges ? { badges: remote.badges } : {})
        }
      }
    } else if (manifest?.trusted && manifest.adapters.versionStatus) {
      const localStatus = await runVersionStatusAdapter(manifest, input.commit, execRunner)
      if (localStatus.runtimeFreshness) {
        inclusion = { ...inclusion, runtimeFreshness: localStatus.runtimeFreshness }
      }
    }
    return inclusion
  }

  async function list(): Promise<{ builds: ReviewBuildEntry[]; health?: ReviewProviderHealth }> {
    const cliBuilds =
      deps.settings.providerMode === 'http'
        ? []
        : await discoverLocalBuilds(allowedBuildDirs, deps.settings.defaultProject, deps.tracker)
    let httpBuilds: ReviewBuildEntry[] = []
    let health: ReviewProviderHealth | undefined
    if (httpProvider) {
      health = await httpProvider.healthz()
      if (health.ok) {
        httpBuilds = await httpProvider.list(deps.settings.defaultProject || undefined)
      }
    }
    const cache = new Map<string, CommitInclusionResult>()
    const existing = [...httpBuilds, ...cliBuilds]
    const builds = [...existing, ...synthesizeManifestWebBuilds(deps.manifests, existing)]
    for (const build of builds) {
      const repoPath =
        build.commit &&
        (matchReviewManifest(deps.manifests, deps.activeWorkspacePath, build.projectId)
          ?.workspacePath ??
          deps.activeWorkspacePath)
      if (!build.commit || !repoPath) {
        continue
      }
      const key = `${repoPath}\0${build.commit}`
      let inclusion = cache.get(key)
      if (!inclusion) {
        inclusion = await evaluateCommitInclusion({
          repoPath,
          targetCommit: build.commit,
          badges: build.badges,
          safeCommit: build.safeCommit,
          runGit
        })
        cache.set(key, inclusion)
      }
      build.inclusion = inclusion
    }
    return { builds, ...(health ? { health } : {}) }
  }

  async function launch(build: ReviewBuildEntry): Promise<ReviewActionFeedback> {
    if (
      build.provider === 'web' ||
      (!build.binaryPath && build.webPlayUrl && build.provider !== 'http')
    ) {
      const manifest = matchReviewManifest(
        deps.manifests,
        deps.activeWorkspacePath,
        build.projectId
      )
      if (manifest && !manifest.trusted) {
        return trustRequiredFeedback(manifest, 'opening web preview', { buildId: build.id })
      }
      const res = build.webPlayUrl
        ? await openExternalUrl(build.webPlayUrl, execRunner)
        : failFeedback('INVALID_TARGET', 'Web preview entry is missing URL.')
      return { ...res, buildId: build.id }
    }
    if (build.provider === 'http') {
      return httpProvider
        ? httpProvider.launch({
            project: build.projectId,
            buildId: build.id,
            app: build.appName,
            commit: build.commit
          })
        : failFeedback('OFFLINE', 'HTTP provider is not configured.', { buildId: build.id })
    }
    return launchLocalBuild(build, allowedBuildDirs, deps.tracker, spawnRunner)
  }

  async function stop(buildId?: string): Promise<ReviewActionFeedback> {
    const stoppedLocal = deps.tracker.stop(buildId)
    if (httpProvider && (buildId === undefined || buildId.startsWith('http:'))) {
      const remoteRes = await httpProvider.stop({
        project: deps.settings.defaultProject || undefined,
        buildId
      })
      if (stoppedLocal.length === 0) {
        return remoteRes
      }
    }
    return {
      ok: true,
      status: 'ok',
      message:
        stoppedLocal.length > 0
          ? `Stopped ${stoppedLocal.length} viewer-tracked process(es).`
          : 'No viewer-tracked running processes to stop.',
      timestamp: Date.now(),
      ...(buildId ? { buildId } : {})
    }
  }

  async function jump(input: {
    manifest?: ReviewManifestSummary
    uri?: string
    stage?: string
    target?: string
    commit?: string
    provider?: string
  }): Promise<ReviewActionFeedback> {
    const { manifest } = input
    if (manifest && !manifest.trusted) {
      return trustRequiredFeedback(manifest, 'jumping', {
        ...(input.stage ? { stageId: input.stage } : {}),
        ...(input.uri ? { uri: input.uri } : {})
      })
    }
    const stageEntry = input.stage ? manifest?.stages.find((s) => s.id === input.stage) : undefined
    if (
      stageEntry?.webPlayUrl &&
      (stageEntry.kind === 'open-url' || (!httpProvider && !manifest?.adapters.reviewJump))
    ) {
      const res = await openExternalUrl(stageEntry.webPlayUrl, execRunner)
      return { ...res, stageId: stageEntry.id, ...(input.uri ? { uri: input.uri } : {}) }
    }
    const preferHttp =
      input.provider === 'http' ||
      deps.settings.providerMode === 'http' ||
      (httpProvider !== null && !manifest?.adapters.reviewJump)
    if (preferHttp && httpProvider) {
      return httpProvider.jump({
        project: manifest?.projectId ?? (deps.settings.defaultProject || undefined),
        uri: input.uri,
        stage: input.stage,
        target: input.target,
        commit: input.commit
      })
    }
    if (!manifest) {
      return failFeedback(
        'INVALID_TARGET',
        'No project manifest or HTTP provider available for jump.'
      )
    }
    const targetOrUri =
      input.uri ?? (input.stage ? `play-stage:${input.stage}` : (input.target ?? ''))
    const res = await runReviewJumpAdapter(
      manifest,
      { targetOrUri, commit: input.commit, isUri: Boolean(input.uri) },
      execRunner
    )
    return {
      ...res,
      ...(input.stage ? { stageId: input.stage } : {}),
      ...(input.uri ? { uri: input.uri } : {})
    }
  }

  return {
    allowedBuildDirs,
    healthz: () => (httpProvider ? httpProvider.healthz() : Promise.resolve(undefined)),
    list,
    status,
    launch,
    stop,
    jump,
    openFolder: (folderPath: string) => openBuildFolder(folderPath, allowedOpenRoots, execRunner),
    openUrl: (url: string) => openExternalUrl(url, execRunner),
    screenshot: (input?: { project?: string; stage?: string; fmt?: 'png' | 'jpeg' }) =>
      httpProvider
        ? httpProvider.screenshot(input)
        : Promise.resolve({
            ok: false as const,
            code: 'OFFLINE' as const,
            message: 'HTTP provider is not configured.'
          })
  }
}

export { HttpReviewProvider, TrackedProcessRegistry, evaluateCommitInclusion }
export { approveManifestRecord, discoverWorkspaceManifest } from './manifest-trust'
