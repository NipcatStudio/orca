import {
  useEffect,
  useMemo,
  useState,
  type ComponentPropsWithoutRef,
  type ElementType,
  type ReactNode
} from 'react'
import { AppWindow, Compass, Play } from 'lucide-react'
import type { ExtraProps } from 'react-markdown'
import { toast } from 'sonner'
import type { CommentMarkdownExtension } from '@/components/comment-markdown/CommentMarkdown'
import { useAppStore } from '@/store'
import {
  ensurePluginPanelsLoaded,
  isLivePlugin,
  usePluginPanelsStore
} from '@/store/plugins/catalog/plugin-contribution-catalog'
import {
  parseNativeChatReviewLink,
  type ParsedReviewLink,
  type ReviewLinkVerb
} from '../../../../../shared/native-chat/review-links/native-chat-review-link'
import { pluginPanelTabKey } from '../../../../../shared/plugins/frames/plugin-tab-key'
import type { PluginHostListEntry } from '../../../../../shared/plugins/plugin-list-entry'

// Hast property sanitize must let through to the span renderer.
const REVIEW_LINK_PROPERTY = 'dataOrcaReviewLink'

export const REVIEW_VIEWER_HANDLE_LINK_COMMAND = 'review-viewer.handleLink'
export const REVIEW_VIEWER_PANEL_ID = 'review-viewer'

const PREFERRED_REVIEW_PLUGIN_IDS = new Set(['review-viewer', 'orca-review-viewer'])

type MarkdownNode = {
  type: string
  url?: string
  data?: { hName?: string; hProperties?: Record<string, string> }
  children?: MarkdownNode[]
}

export type ReviewViewerTarget = {
  pluginKey: string
  tabKey: `plugin:${string}`
  commandId: string
}

type ReviewLinkCommandResult = {
  ok?: boolean
  status?: string
  message?: string
}

type ReviewLinkInvoker = (args: {
  pluginKey: string
  commandId: string
  args?: unknown
  timeoutMs?: number
}) => Promise<unknown>

async function runReviewLinkCommand(
  invokeCommand: ReviewLinkInvoker,
  target: ReviewViewerTarget,
  link: ParsedReviewLink,
  workspaceId: string | undefined,
  setPending: (pending: boolean) => void
): Promise<void> {
  setPending(true)
  try {
    const outcome = (await invokeCommand({
      pluginKey: target.pluginKey,
      commandId: target.commandId,
      args: {
        ...link,
        workspaceId
      }
    })) as ReviewLinkCommandResult | undefined
    if (outcome && typeof outcome === 'object' && outcome.ok === false && outcome.message) {
      if (outcome.status === 'trust_required') {
        toast.info(outcome.message)
      } else {
        toast.error(outcome.message)
      }
    }
  } catch (error) {
    toast.error(error instanceof Error ? error.message : String(error))
  } finally {
    setPending(false)
  }
}

function markReviewLinks(node: MarkdownNode): void {
  for (const child of node.children ?? []) {
    const parsed = child.type === 'link' ? parseNativeChatReviewLink(child.url) : null
    if (!parsed) {
      markReviewLinks(child)
      continue
    }
    child.data = { hName: 'span', hProperties: { [REVIEW_LINK_PROPERTY]: parsed.uri } }
  }
}

function pluginShortId(pluginKey: string): string {
  const dot = pluginKey.indexOf('.')
  return dot === -1 ? pluginKey : pluginKey.slice(dot + 1)
}

/** Finds an enabled plugin providing the review-viewer link command and panel. */
export function findReviewViewerTarget(
  plugins: readonly PluginHostListEntry[]
): ReviewViewerTarget | null {
  const candidates = plugins.filter(
    (plugin) =>
      isLivePlugin(plugin) &&
      plugin.commands.some((command) => command.id === REVIEW_VIEWER_HANDLE_LINK_COMMAND)
  )
  if (candidates.length === 0) {
    return null
  }
  const preferred =
    candidates.find((plugin) => PREFERRED_REVIEW_PLUGIN_IDS.has(pluginShortId(plugin.pluginKey))) ??
    candidates[0]!
  const panel =
    preferred.panels.find((entry) => entry.id === REVIEW_VIEWER_PANEL_ID) ?? preferred.panels[0]
  return {
    pluginKey: preferred.pluginKey,
    tabKey: panel?.tabKey ?? pluginPanelTabKey(preferred.pluginKey, REVIEW_VIEWER_PANEL_ID),
    commandId: REVIEW_VIEWER_HANDLE_LINK_COMMAND
  }
}

function VerbIcon({ verb }: { verb: ReviewLinkVerb }): React.JSX.Element {
  if (verb === 'launch') {
    return <Play className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
  }
  if (verb === 'jump') {
    return <Compass className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
  }
  return <AppWindow className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
}

function ReviewLinkChip({
  link,
  children
}: {
  link: ParsedReviewLink
  children: ReactNode
}): React.JSX.Element {
  const plugins = usePluginPanelsStore((state) => state.plugins)
  const target = useMemo(() => findReviewViewerTarget(plugins), [plugins])
  const [pending, setPending] = useState(false)

  useEffect(() => {
    ensurePluginPanelsLoaded()
  }, [])

  if (!target) {
    return (
      <span data-orca-review-link-state="unavailable" className="text-chat-foreground-faint">
        {children}
      </span>
    )
  }

  const handleClick = async (event: React.MouseEvent<HTMLButtonElement>): Promise<void> => {
    event.stopPropagation()
    if (pending) {
      return
    }
    const appState = useAppStore.getState()
    appState.setRightSidebarTab(target.tabKey)
    appState.setRightSidebarOpen(true)

    const invokeCommand = window.api?.plugins?.invokeCommand
    if (!invokeCommand) {
      return
    }
    await runReviewLinkCommand(
      invokeCommand,
      target,
      link,
      appState.activeWorktreeId ?? undefined,
      setPending
    )
  }

  return (
    <button
      type="button"
      disabled={pending}
      data-orca-review-verb={link.verb}
      onClick={(event) => {
        void handleClick(event)
      }}
      className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-1.5 py-0.5 align-baseline text-xs font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:text-muted-foreground disabled:hover:bg-background"
    >
      <VerbIcon verb={link.verb} />
      <span className="truncate">{children}</span>
    </button>
  )
}

type SpanProps = ComponentPropsWithoutRef<'span'> & ExtraProps

/** Rewrites `[label](orca-review://...)` links into interactive viewer chips before sanitize. */
export function appendNipcatReviewLinks(base: CommentMarkdownExtension): CommentMarkdownExtension {
  const { span } = base.components
  const CustomSpan: ElementType | null = span && typeof span !== 'string' ? span : null
  function ReviewLinkSpan({
    node,
    'data-orca-review-link': rawUri,
    ...props
  }: SpanProps & { 'data-orca-review-link'?: string }): React.JSX.Element {
    const parsed = parseNativeChatReviewLink(rawUri)
    if (parsed) {
      return <ReviewLinkChip link={parsed}>{props.children}</ReviewLinkChip>
    }
    if (CustomSpan) {
      return <CustomSpan node={node} {...props} />
    }
    return <span {...props} />
  }
  return {
    ...base,
    remarkPlugins: [...base.remarkPlugins, () => markReviewLinks],
    sanitizeAttributes: {
      ...base.sanitizeAttributes,
      span: [...(base.sanitizeAttributes.span ?? []), REVIEW_LINK_PROPERTY]
    },
    components: { ...base.components, span: ReviewLinkSpan }
  }
}
