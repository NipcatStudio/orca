import type { OrcaWorkerApi } from 'orca/worker'
import {
  approveManifestRecord,
  discoverWorkspaceManifest,
  revokeManifestRecord
} from './manifest-trust'
import { createReviewProviderClient, TrackedProcessRegistry } from './providers'
import type {
  ReviewActionFeedback,
  ReviewLinkPayload,
  ReviewManifestSummary,
  ReviewViewerSnapshot
} from './protocol'
import {
  asReviewLinkPayload,
  matchBuildForLink,
  readTrustedManifests,
  readWorkerSettings,
  TRUSTED_MANIFESTS_STORAGE_KEY
} from './worker-link-args'

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const tracker = new TrackedProcessRegistry()
  let lastAction: ReviewActionFeedback | null = null
  let highlightedBuildId: string | null = null
  let highlightedStageId: string | null = null
  let pendingLink: ReviewLinkPayload | null = null

  async function loadEnvironment() {
    const [settings, trustedRecords, context, workspaceList] = await Promise.all([
      readWorkerSettings(orca),
      readTrustedManifests(orca),
      orca.host.call('workspace.readContext').catch(() => null),
      orca.host.call('workspace.list').catch(() => ({ workspaces: [], truncated: false }))
    ])
    const activeWorkspace = context?.workspaceId
      ? workspaceList.workspaces.find((w) => w.id === context.workspaceId)
      : undefined
    const activeWorkspacePath = activeWorkspace?.path ?? workspaceList.workspaces[0]?.path ?? null

    const paths = [
      ...new Set(
        workspaceList.workspaces
          .filter((w) => w.hostId === null || w.hostId === 'local')
          .map((w) => w.path)
      )
    ]
    const discovered = await Promise.all(
      paths.map((workspacePath) => discoverWorkspaceManifest(workspacePath, trustedRecords))
    )
    const manifests = discovered.filter((item): item is ReviewManifestSummary => item !== null)
    const client = createReviewProviderClient({ settings, manifests, activeWorkspacePath, tracker })
    return { settings, activeWorkspacePath, manifests, client }
  }

  async function refreshSnapshot(): Promise<ReviewViewerSnapshot> {
    const { settings, activeWorkspacePath, manifests, client } = await loadEnvironment()
    const { builds, health } = await client.list()
    const activeManifest =
      manifests.find((m) => m.workspacePath === activeWorkspacePath) ?? manifests[0]
    const snapshot: ReviewViewerSnapshot = {
      updatedAt: Date.now(),
      activeWorkspacePath,
      activeProjectId: activeManifest?.projectId ?? (settings.defaultProject || null),
      buildsRoots: client.allowedBuildDirs,
      manifests,
      builds,
      trackedProcessCount: tracker.count(),
      lastAction,
      highlightedBuildId,
      highlightedStageId,
      ...(health ? { providerHealth: health } : {})
    }
    orca.panels.post('review-viewer.stateChanged', snapshot)
    return snapshot
  }

  async function executeLink(link: ReviewLinkPayload): Promise<ReviewActionFeedback> {
    const { manifests, activeWorkspacePath, client } = await loadEnvironment()
    const manifest =
      manifests.find((m) => (link.project ? m.projectId === link.project : false)) ??
      manifests.find((m) => m.workspacePath === activeWorkspacePath) ??
      manifests[0]

    highlightedStageId = link.stage ?? null
    if (link.verb === 'panel') {
      const { builds } = await client.list()
      const matched = matchBuildForLink(builds, link)
      highlightedBuildId = matched?.id ?? null
      lastAction = {
        ok: true,
        status: 'ok',
        message: matched
          ? `Focused ${matched.appName} (${matched.buildNumber}) in App Viewer.`
          : 'Focused App Viewer panel.',
        timestamp: Date.now(),
        uri: link.uri,
        ...(matched ? { buildId: matched.id } : {})
      }
      orca.panels.post('review-viewer.linkActivity', lastAction)
      await refreshSnapshot()
      return lastAction
    }

    if (manifest && !manifest.trusted) {
      pendingLink = link
      lastAction = {
        ok: false,
        status: 'trust_required',
        code: 'TRUST_REQUIRED',
        message: `Approve manifest trust for ${manifest.projectId} in App Viewer before running ${link.verb}.`,
        timestamp: Date.now(),
        uri: link.uri,
        workspacePath: manifest.workspacePath,
        pendingLink: link
      }
      orca.panels.post('review-viewer.linkActivity', lastAction)
      await refreshSnapshot()
      return lastAction
    }

    if (link.verb === 'launch') {
      const { builds } = await client.list()
      const matched = matchBuildForLink(builds, link)
      if (matched) {
        highlightedBuildId = matched.id
        lastAction = { ...(await client.launch(matched)), uri: link.uri }
      } else if (manifest?.webPlayUrl) {
        highlightedBuildId = `web:${manifest.projectId}`
        lastAction = { ...(await client.openUrl(manifest.webPlayUrl)), uri: link.uri }
      } else {
        lastAction = {
          ok: false,
          status: 'error',
          code: 'INVALID_TARGET',
          message: `No matching build found for ${link.app ?? link.build ?? link.project ?? link.uri}.`,
          timestamp: Date.now(),
          uri: link.uri
        }
      }
      orca.panels.post('review-viewer.linkActivity', lastAction)
      await refreshSnapshot()
      return lastAction
    }

    const res = await client.jump({
      manifest,
      uri: link.uri,
      stage: link.stage,
      target: link.target,
      commit: link.commit,
      provider: link.provider
    })
    lastAction = { ...res, uri: link.uri }
    orca.panels.post('review-viewer.linkActivity', lastAction)
    await refreshSnapshot()
    return lastAction
  }

  orca.commands.register('review-viewer.refresh', async () => refreshSnapshot())
  orca.commands.register('review-viewer.handleLink', async (rawArgs) => {
    const link = asReviewLinkPayload(rawArgs)
    if (!link) {
      return {
        ok: false,
        status: 'error',
        code: 'INVALID_TARGET',
        message: 'Invalid review link payload.',
        timestamp: Date.now()
      } satisfies ReviewActionFeedback
    }
    return executeLink(link)
  })

  orca.panels.handle('review-viewer.getState', async () => refreshSnapshot())

  orca.panels.handle('review-viewer.approveManifest', async ({ workspacePath }) => {
    const trusted = await readTrustedManifests(orca)
    const manifest = await discoverWorkspaceManifest(workspacePath, trusted)
    if (!manifest) {
      throw new Error(`No manifest found under ${workspacePath}`)
    }
    await orca.storage.set(
      TRUSTED_MANIFESTS_STORAGE_KEY,
      approveManifestRecord(trusted, workspacePath, manifest.contentHash)
    )
    if (pendingLink && (!pendingLink.project || pendingLink.project === manifest.projectId)) {
      const queued = pendingLink
      pendingLink = null
      await executeLink(queued)
      return refreshSnapshot()
    }
    lastAction = {
      ok: true,
      status: 'ok',
      message: `Trusted ${manifest.projectId} manifest (${manifest.contentHash.slice(0, 8)}).`,
      timestamp: Date.now(),
      workspacePath
    }
    return refreshSnapshot()
  })

  orca.panels.handle('review-viewer.revokeManifest', async ({ workspacePath }) => {
    const trusted = await readTrustedManifests(orca)
    await orca.storage.set(
      TRUSTED_MANIFESTS_STORAGE_KEY,
      revokeManifestRecord(trusted, workspacePath)
    )
    lastAction = {
      ok: true,
      status: 'ok',
      message: `Revoked manifest trust for ${workspacePath}.`,
      timestamp: Date.now(),
      workspacePath
    }
    return refreshSnapshot()
  })

  orca.panels.handle('review-viewer.launchBuild', async ({ buildId }) => {
    const { client } = await loadEnvironment()
    const target = (await client.list()).builds.find((b) => b.id === buildId)
    if (!target) {
      lastAction = {
        ok: false,
        status: 'error',
        code: 'INVALID_TARGET',
        message: `Build ${buildId} is no longer listed.`,
        timestamp: Date.now(),
        buildId
      }
      return refreshSnapshot()
    }
    highlightedBuildId = target.id
    lastAction = await client.launch(target)
    return refreshSnapshot()
  })

  orca.panels.handle('review-viewer.jumpStage', async ({ stageId, uri, workspacePath, commit }) => {
    const { manifests, activeWorkspacePath, client } = await loadEnvironment()
    const manifest =
      manifests.find((m) => m.workspacePath === workspacePath) ??
      manifests.find((m) => m.workspacePath === activeWorkspacePath) ??
      manifests[0]
    highlightedStageId = stageId ?? null
    lastAction = await client.jump({ manifest, stage: stageId, uri, commit })
    return refreshSnapshot()
  })

  orca.panels.handle('review-viewer.stopTracked', async (input) => {
    const { client } = await loadEnvironment()
    lastAction = await client.stop(input?.buildId)
    return refreshSnapshot()
  })

  orca.panels.handle('review-viewer.openFolder', async ({ folderPath }) => {
    const { client } = await loadEnvironment()
    lastAction = await client.openFolder(folderPath)
    return refreshSnapshot()
  })

  orca.settings.onDidChange(() => {
    void refreshSnapshot().catch(() => undefined)
  })
}
