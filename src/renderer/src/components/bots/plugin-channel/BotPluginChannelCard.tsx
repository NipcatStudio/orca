import React, { useState } from 'react'
import { Radio, RefreshCw } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import {
  botChannelCalls,
  refreshBotChannelStatus,
  useBotChannelStatus,
  type BotChannelCatalogEntry
} from '@/lib/bot-channel-state'
import type { Bot } from '../../../../../shared/bot-types'
import { BotConnectorDetails, BotConnectorRowFrame } from '../connectors/BotConnectorRow'
import type { BotConnectorStatus } from '../connectors/bot-connector-row-parts'
import type { BotConnectorTitle } from '../connectors/bot-connector-titles'
import { Button } from '../../ui/button'
import { BotPluginChannelPanel } from './BotPluginChannelPanel'

/**
 * A Bot's connector row for a locally hosted channel a plugin contributes: the same frame the
 * built-in channels use, drawn from the channel's own status so no channel is named here. Its
 * settings are the panel its plugin contributes, mounted in the row; the row's own actions go
 * through `bots.channels.*`, so nothing here knows a channel's own RPCs.
 */
export function BotPluginChannelCard({
  bot,
  channel,
  title,
  defaultOpen
}: {
  bot: Bot
  channel: BotChannelCatalogEntry
  title?: BotConnectorTitle
  defaultOpen?: boolean
}): React.JSX.Element {
  const t = useTranslate()
  const view = useBotChannelStatus(bot, channel.source)
  const summary = view.status === 'ready' ? view.summary : null
  const [connecting, setConnecting] = useState(false)
  const connect = (): void => {
    setConnecting(true)
    void botChannelCalls(bot.hostId)
      .invoke({ botId: bot.id, source: channel.source, action: 'connect', params: {} })
      .catch(() => undefined)
      .finally(() => {
        setConnecting(false)
        void refreshBotChannelStatus(bot, channel.source)
      })
  }

  const rowStatus: BotConnectorStatus | null =
    view.status === 'failed'
      ? { label: t('bots.channels.status.checkFailed', 'Check failed'), tone: 'attention' }
      : summary === null
        ? null
        : summary.lastError
          ? { label: t('bots.channels.status.error', 'Needs a look'), tone: 'warning' }
          : summary.connected
            ? { label: t('bots.channels.status.connected', 'Connected'), tone: 'connected' }
            : summary.needsOwner || !summary.configured
              ? {
                  label: t('bots.channels.status.setup', 'Set up'),
                  tone: 'attention',
                  listOnly: true
                }
              : { label: t('bots.channels.status.offline', 'Not connected'), tone: 'neutral' }

  const description =
    summary?.subtitle ??
    (summary?.badgeText ||
      t('bots.channels.description', 'A channel this computer hosts through a plugin.'))

  return (
    <BotConnectorRowFrame
      icon={<Radio className="size-4" />}
      name={{ service: channel.displayName, name: title?.name ?? null }}
      description={description}
      status={rowStatus}
      checking={view.status === 'loading'}
      defaultOpen={defaultOpen}
      actions={{
        update: {
          label: t('bots.channels.checkAgain', 'Check again'),
          onClick: () => void refreshBotChannelStatus(bot, channel.source)
        }
      }}
    >
      <BotConnectorDetails
        rows={[
          {
            label: t('bots.channels.source', 'Channel'),
            value: channel.source
          },
          {
            label: t('bots.channels.state', 'State'),
            value: summary?.state ?? t('bots.channels.unknown', 'Unknown')
          },
          ...(summary?.lastError
            ? [
                {
                  label: t('bots.channels.lastError', 'Last error'),
                  value: summary.lastError
                }
              ]
            : [])
        ]}
      />
      {summary && (summary.needsOwner || !summary.configured) ? (
        <div className="mt-2 flex items-center gap-2">
          <Button variant="outline" size="xs" disabled={connecting} onClick={connect}>
            {t('bots.channels.connect', 'Connect')}
          </Button>
          <span className="text-xs text-muted-foreground">
            {t('bots.channels.connectHint', 'Finish setting this channel up for the Bot.')}
          </span>
        </div>
      ) : null}
      <div className="mt-3 empty:hidden">
        <BotPluginChannelPanel bot={bot} channel={channel} />
        {/* A channel with no settings panel of its own: its plugin still holds them. */}
        {channel.settingsPanelId ? null : (
          <p className="text-xs text-muted-foreground">
            {t(
              'bots.channels.settingsHint',
              'Open the channel’s plugin panel to change how it connects.'
            )}
          </p>
        )}
      </div>
    </BotConnectorRowFrame>
  )
}

/** A row's own retry control, for a card drawn outside the connector list (e.g. a notice). */
export function BotPluginChannelRetry({
  bot,
  source
}: {
  bot: Bot
  source: string
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <button
      type="button"
      className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
      onClick={() => void refreshBotChannelStatus(bot, source)}
    >
      <RefreshCw className="size-3" aria-hidden />
      {t('bots.channels.checkAgain', 'Check again')}
    </button>
  )
}
