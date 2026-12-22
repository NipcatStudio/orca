import type { Translate } from '@/i18n/use-translate'
import type { PluginContribution } from './plugin-contributions'

/** Each channel a plugin hosts on this computer, as one row on the plugin's page. */
export function localChannelContributionRows(
  channels: readonly { displayName: string; source: string }[],
  t: Translate
): PluginContribution[] {
  return channels.map((channel) => ({
    key: `localChannels:${channel.source}`,
    kind: 'localChannels',
    title: channel.displayName,
    detail: t(
      'auto.components.settings.pluginContributions.localChannel',
      'Channel a Bot talks on from this computer'
    ),
    tone: 'default'
  }))
}
