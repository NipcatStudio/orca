import React, { useCallback, useMemo, useRef } from 'react'
import { PLUGIN_PANEL_FRAME_NAME_PREFIX } from '../../../../../shared/plugins/frames/plugin-frame-bridge'
import { usePluginFrameEntry } from '../../plugins/frames/use-plugin-frame-entry'
import { usePluginFrameHost } from '../../plugins/frames/use-plugin-frame-host'
import {
  PluginFrameView,
  usablePluginFrameGuest,
  type PluginFrameElement
} from '../../plugins/frames/plugin-frame-element'
import { fillPluginPanelShell } from '../../plugins/frames/plugin-panel-design-token-css'
import { openPluginPanelFromSettings } from '../../plugins/page/PluginContributionActionPanel'
import { usePluginPanels } from '@/store/plugins/catalog/plugin-contribution-catalog'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '../../ui/button'
import type { Bot } from '../../../../../shared/bot-types'
import type { BotChannelCatalogEntry } from '@/lib/bot-channel-state'

/**
 * A channel's own settings, inside the Bot's connector row: the panel its plugin contributes
 * (`contributes.localChannels.settingsPanelId`), drawn by the same frame host a sidebar panel uses.
 * An `html` panel mounts here; a `components` panel keeps Orca's own controls, so it opens in the
 * panel list instead of being redrawn inside a settings row.
 */
export function BotPluginChannelPanel({
  bot,
  channel
}: {
  bot: Bot
  channel: BotChannelCatalogEntry
}): React.JSX.Element | null {
  const t = useTranslate()
  const pluginKey = channel.pluginKey ?? null
  const panelId = channel.settingsPanelId ?? null
  const panels = usePluginPanels()
  const panel =
    panels.find((entry) => entry.pluginKey === pluginKey && entry.id === panelId) ?? null
  const frameRef = useRef<PluginFrameElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const fitContent = useCallback((height: number) => {
    if (containerRef.current) {
      containerRef.current.style.height = `${height}px`
    }
  }, [])
  const { entry, markUnresponsive, remountGone } = usePluginFrameEntry('panel', pluginKey, panelId)
  const guest = usablePluginFrameGuest(entry.status === 'ready' ? entry.guest : undefined)
  const declarative = entry.status === 'ready' && entry.ui === 'components'
  const shell = entry.status === 'ready' && !guest && !declarative ? entry.html : null
  const panelDocument = useMemo(() => (shell ? fillPluginPanelShell(shell) : null), [shell])
  const frameKey =
    entry.status === 'ready' ? `${pluginKey}:${panelId}:${bot.id}:${entry.revision}` : null
  const { onFrameLoad } = usePluginFrameHost({
    surface: 'panel',
    frameRef,
    // Why null: a components panel runs its own hidden guest through the panel list.
    frameKey: declarative ? null : frameKey,
    sessionToken: entry.status === 'ready' ? entry.sessionToken : null,
    onUnresponsive: markUnresponsive,
    onContentHeight: fitContent,
    onGuestGone: remountGone
  })

  if (!pluginKey || !panelId) {
    return null
  }

  if (declarative) {
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-md border border-border/60 p-3 text-xs text-muted-foreground">
        {t(
          'bots.channels.panelComponents',
          'This channel draws its settings with Orca’s own controls.'
        )}
        <Button
          variant="outline"
          size="xs"
          disabled={panel === null}
          onClick={() => (panel ? openPluginPanelFromSettings(panel) : undefined)}
        >
          {t('bots.channels.openPanel', 'Open its panel')}
        </Button>
      </div>
    )
  }

  if (entry.status === 'loading') {
    return (
      <p className="p-3 text-xs text-muted-foreground">
        {t('bots.channels.panelLoading', 'Loading the channel’s settings…')}
      </p>
    )
  }

  if (entry.status !== 'ready') {
    return (
      <p className="p-3 text-xs text-muted-foreground">
        {entry.status === 'unresponsive'
          ? t('bots.channels.panelUnresponsive', 'The channel’s settings panel stopped responding.')
          : t('bots.channels.panelFailed', 'The channel’s settings panel could not be loaded.')}
      </p>
    )
  }

  return (
    <div
      key={frameKey}
      ref={containerRef}
      className="box-content flex h-[72vh] min-h-[30rem] flex-col overflow-clip rounded-md border border-border/60 bg-background"
    >
      <PluginFrameView
        frameRef={frameRef}
        guest={guest}
        name={`${PLUGIN_PANEL_FRAME_NAME_PREFIX}${pluginKey}:${panelId}:${bot.id}`}
        srcDoc={panelDocument ?? ''}
        onLoad={onFrameLoad}
        title={t('bots.channels.settings', 'Settings')}
      />
    </div>
  )
}
