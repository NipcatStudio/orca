export type CommitBadgeState = 'starting' | 'success' | 'warning' | 'failure' | 'skipped'

export type CommitBadge = {
  name: string
  state: CommitBadgeState
  url?: string
}

export type CommitInclusionState = 'included' | 'superseded' | 'not_included' | 'unknown'

export type RuntimeFreshnessState =
  | 'fresh'
  | 'loaded_stale_binary'
  | 'offline'
  | 'wrong_workspace'
  | 'unknown'

export type ProviderErrorCode =
  | 'BUSY'
  | 'VERSION_MISMATCH'
  | 'DIRTY_ASSETS'
  | 'TRUST_REQUIRED'
  | 'INVALID_TARGET'
  | 'OFFLINE'
  | 'UNKNOWN'

export type SupersedingCommit = {
  sha: string
  shortSha: string
  subject: string
  overlappingFiles: string[]
}

export type CommitInclusionResult = {
  state: CommitInclusionState
  targetCommit: string
  headCommit: string | null
  branch: string | null
  safeCommit?: string
  badges?: CommitBadge[]
  touchedFiles: string[]
  supersedingCommits: SupersedingCommit[]
  runtimeFreshness?: RuntimeFreshnessState
  detail?: string
}

export type ReviewStageEntry = {
  id: string
  kind: string
  description?: string
  level?: string
  requiresPie?: boolean
  webPlayUrl?: string
}

export type ReviewManifestSummary = {
  workspacePath: string
  manifestPath: string
  source: 'delivery' | 'orca-fallback'
  contentHash: string
  trusted: boolean
  previouslyTrustedHash: string | null
  projectId: string
  engine: string
  stages: ReviewStageEntry[]
  adapters: {
    versionStatus?: string
    reviewJump?: string
  }
  bridge?: {
    host: string
    port: number
  }
  buildsDirs: string[]
  httpProviderUrl?: string
  webPlayUrl?: string
}

export type ReviewBuildEntry = {
  id: string
  appName: string
  projectId: string
  buildNumber: string
  version: string
  commit?: string
  branch?: string
  safeCommit?: string
  badges?: CommitBadge[]
  updatedAt: number
  binaryPath?: string
  folderPath?: string
  webPlayUrl?: string
  provider: 'cli' | 'http' | 'web'
  running: boolean
  trackedByViewer: boolean
  inclusion?: CommitInclusionResult
}

export type ReviewLinkPayload = {
  uri: string
  scheme?: 'orca-review' | 'review'
  verb: 'launch' | 'jump' | 'panel'
  params: Record<string, string>
  project?: string
  kind?: string
  target?: string
  stage?: string
  asset?: string
  commit?: string
  build?: string
  line?: number
  camera?: number[]
  app?: string
  provider?: string
  workspaceId?: string
}

export type ReviewActionFeedback = {
  ok: boolean
  status: 'ok' | 'running' | 'trust_required' | 'blocked' | 'error'
  code?: ProviderErrorCode
  message: string
  timestamp: number
  uri?: string
  buildId?: string
  stageId?: string
  workspacePath?: string
  webPlayUrl?: string
  pendingLink?: ReviewLinkPayload
}

export type ReviewProviderHealth = {
  ok: boolean
  url?: string
  detail?: string
}

export type ReviewViewerSnapshot = {
  updatedAt: number
  activeWorkspacePath: string | null
  activeProjectId: string | null
  buildsRoots: string[]
  manifests: ReviewManifestSummary[]
  builds: ReviewBuildEntry[]
  trackedProcessCount: number
  lastAction: ReviewActionFeedback | null
  highlightedBuildId: string | null
  highlightedStageId: string | null
  providerHealth?: ReviewProviderHealth
}

export type ReviewViewerSettings = {
  buildsDirs: string[]
  httpProviderUrl: string
  httpTokenPath: string
  defaultProject: string
  providerMode: 'auto' | 'cli' | 'http'
}

declare module 'orca' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginRequests {
    'review-viewer.getState': {
      input?: { refresh?: boolean }
      output: ReviewViewerSnapshot
    }
    'review-viewer.approveManifest': {
      input: { workspacePath: string }
      output: ReviewViewerSnapshot
    }
    'review-viewer.revokeManifest': {
      input: { workspacePath: string }
      output: ReviewViewerSnapshot
    }
    'review-viewer.launchBuild': {
      input: { buildId: string }
      output: ReviewViewerSnapshot
    }
    'review-viewer.jumpStage': {
      input: { stageId?: string; uri?: string; workspacePath?: string; commit?: string }
      output: ReviewViewerSnapshot
    }
    'review-viewer.stopTracked': {
      input?: { buildId?: string }
      output: ReviewViewerSnapshot
    }
    'review-viewer.openFolder': {
      input: { folderPath: string }
      output: ReviewViewerSnapshot
    }
  }

  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginPanelEvents {
    'review-viewer.stateChanged': ReviewViewerSnapshot
    'review-viewer.linkActivity': ReviewActionFeedback
  }
}
