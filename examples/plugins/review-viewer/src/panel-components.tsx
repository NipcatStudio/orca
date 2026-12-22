import {
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  IconButton,
  RelativeTime,
  Row,
  Stack,
  Text,
  type Tone
} from 'orca'
import type {
  CommitBadge,
  CommitBadgeState,
  CommitInclusionResult,
  CommitInclusionState,
  ReviewActionFeedback,
  ReviewBuildEntry,
  ReviewManifestSummary
} from './protocol'

const INCLUSION_BADGE: Record<CommitInclusionState, { label: string; tone: Tone }> = {
  included: { label: '已包含', tone: 'success' },
  superseded: { label: '已被覆盖', tone: 'warning' },
  not_included: { label: '未包含', tone: 'danger' },
  unknown: { label: '状态未知', tone: 'neutral' }
}

const COMMIT_BADGE_TONE: Record<CommitBadgeState, Tone> = {
  starting: 'accent',
  success: 'success',
  warning: 'warning',
  failure: 'danger',
  skipped: 'neutral'
}

function inclusionDetailText(inclusion: CommitInclusionResult): string | null {
  if (inclusion.state === 'superseded' && inclusion.supersedingCommits.length > 0) {
    const latest = inclusion.supersedingCommits[0]!
    return `覆盖提交 ${latest.shortSha} (${latest.subject}) · 重叠 ${latest.overlappingFiles.length} 个文件: ${latest.overlappingFiles.slice(0, 3).join(', ')}`
  }
  return inclusion.detail ?? null
}

function CommitBadgesRow({ badges }: { badges: readonly CommitBadge[] }) {
  return (
    <Row gap="xs" wrap>
      {badges.map((badge) => (
        <Badge key={`${badge.name}:${badge.state}`} tone={COMMIT_BADGE_TONE[badge.state]}>
          {badge.name}: {badge.state}
        </Badge>
      ))}
    </Row>
  )
}

export function ActionFeedbackBanner({
  feedback,
  onDismiss
}: {
  feedback: ReviewActionFeedback
  onDismiss: () => void
}) {
  const tone: Tone = feedback.ok
    ? feedback.status === 'running'
      ? 'success'
      : 'accent'
    : feedback.status === 'trust_required' || feedback.status === 'blocked'
      ? 'warning'
      : 'danger'
  const icon = feedback.ok ? 'check' : feedback.status === 'error' ? 'error' : 'warning'
  const title = feedback.code ? `${feedback.status} (${feedback.code})` : '操作反馈'

  return (
    <Callout tone={tone} title={title} icon={icon}>
      <Stack gap="xs">
        <Text size="xs">{feedback.message}</Text>
        <Row justify="between" align="center">
          {feedback.uri ? (
            <Text muted size="xs" truncate>
              {feedback.uri}
            </Text>
          ) : (
            <Text muted size="xs">
              <RelativeTime at={feedback.timestamp} format="short" />
            </Text>
          )}
          <Button size="xs" variant="ghost" icon="close" onPress={onDismiss}>
            关闭
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

export function TrustApprovalBanner({
  manifest,
  busy,
  onApprove
}: {
  manifest: ReviewManifestSummary
  busy: boolean
  onApprove: (workspacePath: string) => void
}) {
  const shortHash = manifest.contentHash.slice(0, 12)
  const changed = Boolean(manifest.previouslyTrustedHash)
  return (
    <Callout
      tone="warning"
      title={
        changed
          ? `清单内容已变更: ${manifest.projectId}`
          : `首次使用需确认信任: ${manifest.projectId}`
      }
      icon="warning"
    >
      <Stack gap="xs">
        <Text size="xs">
          {manifest.manifestPath} · SHA-256 {shortHash}
        </Text>
        <Row justify="between" align="center">
          <Text muted size="xs">
            {manifest.source === 'delivery' ? '.delivery/project.json' : '.orca/review-viewer.json'}
          </Text>
          <Button
            size="xs"
            variant="solid"
            tone="warning"
            icon="check"
            disabled={busy}
            onPress={() => onApprove(manifest.workspacePath)}
          >
            信任并启用
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

export function BuildCard({
  build,
  highlighted,
  busy,
  onLaunch,
  onStop,
  onOpenFolder,
  onOpenWebPreview
}: {
  build: ReviewBuildEntry
  highlighted: boolean
  busy: boolean
  onLaunch: (buildId: string) => void
  onStop: (buildId: string) => void
  onOpenFolder: (folderPath: string) => void
  onOpenWebPreview: (url: string) => void
}) {
  const inclusion = build.inclusion
  const badge = inclusion ? INCLUSION_BADGE[inclusion.state] : null
  const detail = inclusion ? inclusionDetailText(inclusion) : null
  const safeCommit = build.safeCommit ?? inclusion?.safeCommit
  const badges = build.badges ?? inclusion?.badges

  return (
    <Box
      gap="xs"
      padding="sm"
      border={highlighted ? 'accent' : true}
      radius="md"
      background={highlighted ? 'accent' : 'card'}
    >
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center">
          <Text weight="semibold" size="sm">
            Build #{build.buildNumber}
          </Text>
          <Badge tone={build.provider === 'cli' ? 'neutral' : 'accent'}>{build.provider}</Badge>
          {build.running ? <Badge tone="success">运行中</Badge> : null}
        </Row>
        {badge ? <Badge tone={badge.tone}>{badge.label}</Badge> : null}
      </Row>

      <Row gap="xs" align="center" wrap>
        <Text muted size="xs">
          {build.version}
          {build.commit ? ` · ${build.commit.slice(0, 8)}` : ''}
          {build.branch ? ` (${build.branch})` : ''}
        </Text>
        {safeCommit ? <Badge tone="neutral">safe: {safeCommit.slice(0, 8)}</Badge> : null}
        {inclusion?.runtimeFreshness && inclusion.runtimeFreshness !== 'fresh' ? (
          <Badge
            tone={inclusion.runtimeFreshness === 'loaded_stale_binary' ? 'warning' : 'neutral'}
          >
            {inclusion.runtimeFreshness}
          </Badge>
        ) : null}
      </Row>

      {badges && badges.length > 0 ? <CommitBadgesRow badges={badges} /> : null}
      {detail ? (
        <Text muted size="xs">
          {detail}
        </Text>
      ) : null}

      <Row justify="between" align="center" gap="xs">
        <Text muted size="xs">
          更新于 <RelativeTime at={build.updatedAt} format="short" />
        </Text>
        <Row gap="xs">
          {build.folderPath ? (
            <IconButton
              icon="folder"
              label="打开目录"
              size="xs"
              variant="ghost"
              disabled={busy}
              onPress={() => onOpenFolder(build.folderPath!)}
            />
          ) : null}
          {build.webPlayUrl ? (
            <Button
              size="xs"
              variant="outline"
              icon="globe"
              disabled={busy}
              onPress={() => onOpenWebPreview(build.webPlayUrl!)}
            >
              网页试玩
            </Button>
          ) : null}
          {build.running && build.trackedByViewer ? (
            <Button
              size="xs"
              variant="outline"
              tone="danger"
              icon="stop"
              disabled={busy}
              onPress={() => onStop(build.id)}
            >
              停止
            </Button>
          ) : build.provider !== 'web' ? (
            <Button
              size="xs"
              variant="outline"
              icon="play"
              disabled={busy}
              onPress={() => onLaunch(build.id)}
            >
              启动
            </Button>
          ) : null}
        </Row>
      </Row>
    </Box>
  )
}

export function ManifestStagesGroup({
  manifest,
  highlightedStageId,
  busy,
  onJumpStage,
  onOpenWebPreview
}: {
  manifest: ReviewManifestSummary
  highlightedStageId: string | null
  busy: boolean
  onJumpStage: (stageId: string, workspacePath: string) => void
  onOpenWebPreview: (url: string) => void
}) {
  if (manifest.stages.length === 0) {
    return null
  }
  return (
    <Collapsible
      title={`${manifest.projectId} 评审舞台 (${manifest.stages.length})`}
      description={manifest.engine}
      defaultOpen
    >
      <Stack gap="xs">
        {manifest.stages.map((stage) => {
          const isHighlighted = highlightedStageId === stage.id
          return (
            <Box
              key={stage.id}
              direction="row"
              justify="between"
              align="center"
              gap="sm"
              padding="xs"
              border={isHighlighted ? 'accent' : true}
              radius="md"
              background={isHighlighted ? 'accent' : 'none'}
            >
              <Stack gap="none">
                <Row gap="xs" align="center">
                  <Text size="xs" weight="semibold">
                    {stage.id}
                  </Text>
                  <Badge tone="neutral">{stage.kind}</Badge>
                </Row>
                {stage.description ? (
                  <Text muted size="xs">
                    {stage.description}
                  </Text>
                ) : null}
              </Stack>
              <Row gap="xs">
                {stage.webPlayUrl ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    icon="globe"
                    disabled={busy}
                    onPress={() => onOpenWebPreview(stage.webPlayUrl!)}
                  >
                    网页试玩
                  </Button>
                ) : null}
                {stage.kind !== 'open-url' ? (
                  <Button
                    size="xs"
                    variant="outline"
                    icon="next"
                    disabled={busy}
                    onPress={() => onJumpStage(stage.id, manifest.workspacePath)}
                  >
                    直达
                  </Button>
                ) : null}
              </Row>
            </Box>
          )
        })}
      </Stack>
    </Collapsible>
  )
}
