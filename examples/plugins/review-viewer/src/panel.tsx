import {
  atom,
  Badge,
  Button,
  Collapsible,
  EmptyState,
  Heading,
  Input,
  on,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import {
  ActionFeedbackBanner,
  BuildCard,
  ManifestStagesGroup,
  TrustApprovalBanner
} from './panel-components'
import type { ReviewBuildEntry, ReviewViewerSnapshot } from './protocol'

const snapshot = atom<ReviewViewerSnapshot | null>(null)
const searchQuery = atom('reviewViewer.search', '', { persist: 'memory' })
const sortOrder = atom<'recent' | 'build' | 'name'>('reviewViewer.sort', 'recent', {
  persist: 'plugin'
})
const loading = atom(true)
const busyAction = atom(false)
const dismissedTimestamp = atom<number | null>(null)

async function requestState(): Promise<void> {
  set(loading, true)
  try {
    const next = await plugin.request('review-viewer.getState')
    set(snapshot, next)
  } finally {
    set(loading, false)
  }
}

async function runPanelAction(action: () => Promise<ReviewViewerSnapshot>): Promise<void> {
  if (read(busyAction)) {
    return
  }
  set(busyAction, true)
  try {
    const next = await action()
    set(snapshot, next)
    set(dismissedTimestamp, null)
  } finally {
    set(busyAction, false)
  }
}

const nameCollator = new Intl.Collator()
const numericBuildCollator = new Intl.Collator(undefined, { numeric: true })

function sortBuilds(
  builds: readonly ReviewBuildEntry[],
  order: 'recent' | 'build' | 'name'
): ReviewBuildEntry[] {
  return [...builds].sort((a, b) => {
    if (order === 'name') {
      return nameCollator.compare(a.appName, b.appName) || b.updatedAt - a.updatedAt
    }
    if (order === 'build') {
      return numericBuildCollator.compare(b.buildNumber, a.buildNumber) || b.updatedAt - a.updatedAt
    }
    return b.updatedAt - a.updatedAt
  })
}

function groupByApp(builds: readonly ReviewBuildEntry[]): [string, ReviewBuildEntry[]][] {
  const groups = new Map<string, ReviewBuildEntry[]>()
  for (const build of builds) {
    const list = groups.get(build.appName) ?? []
    list.push(build)
    groups.set(build.appName, list)
  }
  return [...groups.entries()]
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('review-viewer.stateChanged', (next) => {
      set(snapshot, next)
      set(loading, false)
    }),
    plugin.on('review-viewer.linkActivity', (feedback) => {
      set(dismissedTimestamp, null)
      const current = read(snapshot)
      if (current) {
        set(snapshot, { ...current, lastAction: feedback })
      }
    }),
    on('workspace.changed', () => {
      void requestState().catch(() => undefined)
    })
  )
  void requestState().catch(() => set(loading, false))
}

export default function AppViewerPanel() {
  const current = read(snapshot)
  const query = read(searchQuery).trim().toLowerCase()
  const order = read(sortOrder)
  const isLoading = read(loading)
  const isBusy = read(busyAction)
  const dismissedAt = read(dismissedTimestamp)

  const filteredBuilds = (current?.builds ?? []).filter((build) => {
    if (!query) {
      return true
    }
    return (
      build.appName.toLowerCase().includes(query) ||
      build.version.toLowerCase().includes(query) ||
      build.buildNumber.toLowerCase().includes(query) ||
      (build.commit?.toLowerCase().includes(query) ?? false) ||
      build.projectId.toLowerCase().includes(query)
    )
  })
  const sortedBuilds = sortBuilds(filteredBuilds, order)
  const appGroups = groupByApp(sortedBuilds)
  const untrustedManifests = (current?.manifests ?? []).filter((m) => !m.trusted)
  const activeFeedback =
    current?.lastAction && current.lastAction.timestamp !== dismissedAt ? current.lastAction : null

  const subtitle = current?.activeProjectId
    ? `${current.activeProjectId}${current.buildsRoots[0] ? ` · ${current.buildsRoots[0]}` : ''}`
    : (current?.buildsRoots[0] ?? '未配置构建目录或工作区清单')

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Stack gap="none">
          <Heading level={2}>App Viewer</Heading>
          <Text muted size="xs" truncate>
            {subtitle}
          </Text>
        </Stack>
        {current?.providerHealth ? (
          <Badge tone={current.providerHealth.ok ? 'success' : 'warning'}>
            {current.providerHealth.ok ? 'HTTP 在线' : 'HTTP 离线'}
          </Badge>
        ) : null}
      </Row>

      <Row gap="xs" align="center">
        <Input
          label="搜索应用或构建"
          labelHidden
          type="search"
          placeholder="搜索名称、版本或 Build"
          value={read(searchQuery)}
          onChange={(value) => set(searchQuery, value)}
        />
        <Button
          size="sm"
          variant="outline"
          icon="refresh"
          disabled={isLoading || isBusy}
          onPress={() => void requestState()}
        >
          刷新
        </Button>
        <Button
          size="sm"
          variant="outline"
          tone="danger"
          icon="stop"
          disabled={isBusy || (current?.trackedProcessCount ?? 0) === 0}
          onPress={() => void runPanelAction(() => plugin.request('review-viewer.stopTracked', {}))}
        >
          退出游戏
        </Button>
      </Row>

      {activeFeedback ? (
        <ActionFeedbackBanner
          feedback={activeFeedback}
          onDismiss={() => set(dismissedTimestamp, activeFeedback.timestamp)}
        />
      ) : null}

      {untrustedManifests.map((manifest) => (
        <TrustApprovalBanner
          key={`${manifest.workspacePath}:${manifest.contentHash}`}
          manifest={manifest}
          busy={isBusy}
          onApprove={(workspacePath) =>
            void runPanelAction(() =>
              plugin.request('review-viewer.approveManifest', { workspacePath })
            )
          }
        />
      ))}

      <Row justify="between" align="center" gap="xs">
        <Text muted size="xs">
          {appGroups.length} 个应用 · {sortedBuilds.length} 个构建
        </Text>
        <Select
          label="排序方式"
          labelHidden
          value={order}
          options={[
            { value: 'recent', label: '最近更新优先' },
            { value: 'build', label: 'Build 编号' },
            { value: 'name', label: '应用名称' }
          ]}
          onChange={(value) => {
            if (value === 'recent' || value === 'build' || value === 'name') {
              set(sortOrder, value)
            }
          }}
        />
      </Row>

      <Separator />

      {isLoading && !current ? (
        <Row gap="sm" align="center">
          <Spinner label="正在加载构建列表" />
          <Text muted size="xs">
            正在扫描构建与仓库提交状态...
          </Text>
        </Row>
      ) : null}

      {!isLoading && appGroups.length === 0 ? (
        <EmptyState
          icon="layers"
          title="暂无可预览构建"
          description="可在插件设置配置构建目录或 HTTP Provider URL，或打开包含 .delivery/project.json 的工作区。"
        />
      ) : null}

      {appGroups.map(([appName, builds]) => (
        <Collapsible
          key={appName}
          title={appName}
          description={`${builds.length} 个构建`}
          defaultOpen
        >
          <Stack gap="xs">
            {builds.map((build) => (
              <BuildCard
                key={build.id}
                build={build}
                highlighted={current?.highlightedBuildId === build.id}
                busy={isBusy}
                onLaunch={(buildId) =>
                  void runPanelAction(() =>
                    plugin.request('review-viewer.launchBuild', { buildId })
                  )
                }
                onStop={(buildId) =>
                  void runPanelAction(() =>
                    plugin.request('review-viewer.stopTracked', { buildId })
                  )
                }
                onOpenFolder={(folderPath) =>
                  void runPanelAction(() =>
                    plugin.request('review-viewer.openFolder', { folderPath })
                  )
                }
                onOpenWebPreview={(url) => void shell.openExternal(url)}
              />
            ))}
          </Stack>
        </Collapsible>
      ))}

      {(current?.manifests ?? []).map((manifest) => (
        <ManifestStagesGroup
          key={manifest.workspacePath}
          manifest={manifest}
          highlightedStageId={current?.highlightedStageId ?? null}
          busy={isBusy}
          onJumpStage={(stageId, workspacePath) =>
            void runPanelAction(() =>
              plugin.request('review-viewer.jumpStage', { stageId, workspacePath })
            )
          }
          onOpenWebPreview={(url) => void shell.openExternal(url)}
        />
      ))}
    </Stack>
  )
}
