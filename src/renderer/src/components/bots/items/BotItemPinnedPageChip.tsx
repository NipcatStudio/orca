import { Copy, ExternalLink, Globe, LayoutDashboard } from 'lucide-react'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { canClientOsOpenWorkspaceFile } from '@/runtime/files/workspace-file-host-routing'
import { wslHostDefaultAppOwner } from '@/runtime/files/reads/runtime-file-wsl-host-open'
import { useTranslate } from '@/i18n/use-translate'
import { resolveSshWorkspaceBrowserRouteEligibility } from '@/lib/browser/workspace/ssh-workspace-browser-route-eligibility'
import { canOpenRemoteLinkInWorkspaceBrowser } from '@/lib/browser/workspace/workspace-browser-route-eligibility'
import { showBrowserOpenFailure } from '@/lib/browser/workspace/workspace-browser-open-failure-toast'
import {
  openRoutedHttpLink,
  type HttpLinkDestination
} from '@/lib/browser/navigation/http-link-destinations'
import { cn } from '@/lib/class-names'
import { useAppStore } from '@/store'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { isLoopbackBrowserUrl } from '../../../../../shared/browser/navigation/loopback-browser-url'
import type { BotItemPinnedPage } from '../../../../../shared/bots/bot-item-pinned-page'
import { remoteBrowserServiceUnavailableNotice } from '../../browser-pane/stream-remote/remote-browser-stream-status'
import { resolveNativeChatHttpLinkSourceOwner } from '../../native-chat/links/actions/native-chat-http-link-source-owner'
import {
  botItemFilePath,
  openBotItemPinnedFile,
  type BotItemFileContext
} from './bot-item-file-open'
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
  const open = (destination: HttpLinkDestination): void => {
    if (page.kind === 'file') {
      if (fileContext && openBotItemPinnedFile(page.path, fileContext, destination)) {
        onLinkOpened?.()
      }
      return
    }
    const { url } = page
    const state = useAppStore.getState()
    const target = resolveBotItemWebLinkTarget(state, bot)
    const sourceOwner = target && resolveNativeChatHttpLinkSourceOwner(state, target.worktreeId)
    if (
      !target ||
      !sourceOwner ||
      sourceOwner.kind === 'unknown' ||
      (sourceOwner.kind === 'local'
        ? bot.hostId !== 'local'
        : (destination === 'orca' || isLoopbackBrowserUrl(url)) &&
          !canOpenRemoteLinkInWorkspaceBrowser(state, target.worktreeId, sourceOwner, url))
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
      forceDestination: destination
    })
    onLinkOpened?.()
  }
  const download =
    page.kind === 'file' &&
    fileContext &&
    !canClientOsOpenWorkspaceFile(fileContext.runtimeContext) &&
    !wslHostDefaultAppOwner(fileContext.runtimeContext)
  const copy = (): void => {
    const value =
      page.kind === 'web'
        ? page.url
        : ((fileContext && botItemFilePath(page.path, fileContext)) ?? page.path)
    void window.api.ui.writeClipboardText(value).catch(() => {})
  }
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button
          type="button"
          data-bot-item-pinned-page=""
          title={page.tip}
          disabled={disabled}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            open('orca')
          }}
          className={cn(
            'flex h-6 w-fit max-w-md min-w-0 items-center gap-1.5 rounded-full border border-border bg-muted/40 px-2 text-xs text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-default disabled:border-dashed disabled:bg-transparent disabled:text-muted-foreground disabled:hover:bg-transparent',
            className
          )}
        >
          <Icon className="size-3 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate">{page.label}</span>
          <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem disabled={disabled} onSelect={() => open('orca')}>
          <Globe />
          {t(
            'components.native-chat.textAttachmentPreview.openInOrcaBrowser',
            'Open in Orca browser'
          )}
        </ContextMenuItem>
        <ContextMenuItem disabled={disabled} onSelect={() => open('system')}>
          <ExternalLink />
          {download
            ? t(
                'auto.components.terminal.pane.TerminalLinkActionPopover.downloadOpenWithDefaultApp',
                'Download & open with default app'
              )
            : t(
                'components.native-chat.textAttachmentPreview.openInSystemBrowser',
                'Open in system browser'
              )}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={copy}>
          <Copy />
          {page.kind === 'file'
            ? t('bots.row.copyPath', 'Copy Path')
            : t('auto.components.terminal.pane.TerminalLinkActionPopover.copyLink', 'Copy link')}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}
