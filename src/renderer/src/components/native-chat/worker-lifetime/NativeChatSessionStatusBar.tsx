import { useMemo } from 'react'
import { useWorkerAutoClose } from '@/runtime/agent-orchestration/worker-auto-close'
import { useTranslate } from '@/i18n/use-translate'
import { PaneTopBanner } from '../../terminal-pane/appearance/pane-top-banner/PaneTopWarningBanner'
import { workerAutoCloseBannerProps } from '../../terminal-pane/worker-lifetime/worker-auto-close-banner'
import type { NativeChatStructuredViewProps } from '../native-chat-view-types'
import { chatPaneKey } from '../../../../../shared/agent-session/view/structured-agent-session-projection'

/** A chat's top status bar: the item it belongs to (`leading`), and a temporary orchestration worker's
 *  notice, as a terminal worker shows it. The bar stays for the item whether or not the notice shows.
 *  `workerLeading` mounts only beside that notice, so its reads run for workers alone. */
export function NativeChatSessionStatusBar({
  pane: { sessionId, target: chatTarget, isVisible },
  leading = null,
  workerLeading = null
}: {
  pane: Pick<NativeChatStructuredViewProps, 'sessionId' | 'target' | 'isVisible'>
  leading?: React.ReactNode
  workerLeading?: React.ReactNode
}): React.JSX.Element | null {
  const t = useTranslate()
  const environmentId = chatTarget.kind === 'local' ? null : (chatTarget.environmentId ?? null)
  const target = useMemo(
    () =>
      environmentId !== null
        ? { kind: 'environment' as const, environmentId }
        : { kind: 'local' as const },
    [environmentId]
  )
  const subject = useMemo(() => ({ sessionId }), [sessionId])
  const { state, nowMs, keepOpen } = useWorkerAutoClose(
    target,
    subject,
    chatPaneKey(sessionId),
    isVisible
  )
  const banner = workerAutoCloseBannerProps(state, nowMs, keepOpen, t, environmentId)
  // In flow, so messages start below it. Not `font-sans`: chat maps that to its font, which can be monospace.
  // px-2 lines it up with the chat's pane header, which has no floating controls to clear.
  if (banner) {
    return (
      <PaneTopBanner
        {...banner}
        leading={leading ?? workerLeading}
        className="shrink-0 px-2 font-(family-name:--font-sans)"
      />
    )
  }
  // No worker notice: the bar still stands for the item the chat belongs to.
  return leading ? (
    <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border px-2 font-(family-name:--font-sans) text-xs">
      {leading}
    </div>
  ) : null
}
