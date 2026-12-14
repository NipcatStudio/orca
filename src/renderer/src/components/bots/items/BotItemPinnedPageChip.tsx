// The item's pinned page pill: its newest local page file or page link, right beside the chat and
// lane pills. Files use the item's explicit Orca browser destination; web pages reuse the item's own
// host-aware source resolver, so a remote bot's page never borrows an unrelated active workspace.
import { ExternalLink, Globe, LayoutDashboard } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { resolveSshWorkspaceBrowserRouteEligibility } from '@/lib/browser/workspace/ssh-workspace-browser-route-eligibility'
import { canOpenRemoteLinkInWorkspaceBrowser } from '@/lib/browser/workspace/workspace-browser-route-eligibility'
import { showBrowserOpenFailure } from '@/lib/browser/workspace/workspace-browser-open-failure-toast'
import { openRoutedHttpLink } from '@/lib/browser/navigation/http-link-destinations'
import { cn } from '@/lib/class-names'
import { useAppStore } from '@/store'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { isLoopbackBrowserUrl } from '../../../../../shared/browser/navigation/loopback-browser-url'
import type { BotItemPinnedPage } from '../../../../../shared/bots/bot-item-pinned-page'
import { remoteBrowserServiceUnavailableNotice } from '../../browser-pane/stream-remote/remote-browser-stream-status'
import { resolveNativeChatHttpLinkSourceOwner } from '../../native-chat/links/actions/native-chat-http-link-source-owner'
import { handleBotItemFileLinkClick, type BotItemFileContext } from './bot-item-file-open'
import { resolveBotItemWebLinkTarget } from './bot-item-link-context'
import { useBotItemLinkOpened } from './bot-item-link-opened'

export function BotItemPinnedPageChip({
  bot,
  page,
  fileContext,
  className
}: {
  bot: { hostId: ExecutionHostId; folderWorkspaceId: string }
  page: BotItemPinnedPage
  fileContext: BotItemFileContext | undefined
  className?: string
}): React.JSX.Element {
  const t = useTranslate()
  const onLinkOpened = useBotItemLinkOpened()
  const disabled = page.kind === 'file' && !fileContext
  const Icon = page.kind === 'file' ? LayoutDashboard : Globe
  const openWeb = (url: string): void => {
    const state = useAppStore.getState()
    const target = resolveBotItemWebLinkTarget(state, bot)
    const sourceOwner = target && resolveNativeChatHttpLinkSourceOwner(state, target.worktreeId)
    if (
      !target ||
      !sourceOwner ||
      (sourceOwner.kind === 'local'
        ? bot.hostId !== 'local'
        : !canOpenRemoteLinkInWorkspaceBrowser(state, target.worktreeId, sourceOwner, url))
    ) {
      if (bot.hostId === 'local' || !isLoopbackBrowserUrl(url)) {
        showBrowserOpenFailure(null)
        return
      }
      const ssh = resolveSshWorkspaceBrowserRouteEligibility(
        bot.hostId,
        state.settings,
        state.runtimeEnvironments
      )
      const message = ssh
        ? t('browser.sshRoute.errorTitle', 'SSH browser routing unavailable')
        : remoteBrowserServiceUnavailableNotice()
      showBrowserOpenFailure(new Error(message))
      return
    }
    openRoutedHttpLink(url, {
      worktreeId: target.worktreeId,
      ...(target.sourceTabId ? { sourceTabId: target.sourceTabId } : {}),
      sourceOwner,
      forceDestination: 'orca'
    })
    onLinkOpened?.()
  }
  const open = (event: React.MouseEvent<HTMLButtonElement>): void => {
    if (page.kind === 'file') {
      if (
        fileContext &&
        handleBotItemFileLinkClick(page.path, fileContext, event, null, {
          explicitDestination: 'orca-browser'
        })
      ) {
        onLinkOpened?.()
      }
      return
    }
    openWeb(page.url)
  }
  return (
    <button
      type="button"
      data-bot-item-pinned-page=""
      title={page.tip}
      disabled={disabled}
      onClick={open}
      className={cn(
        'flex h-6 max-w-40 min-w-0 shrink items-center gap-1.5 rounded-full border border-border bg-muted/40 px-2 text-xs text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-default disabled:border-dashed disabled:bg-transparent disabled:text-muted-foreground disabled:hover:bg-transparent',
        className
      )}
    >
      <Icon className="size-3 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{page.label}</span>
      <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
    </button>
  )
}
