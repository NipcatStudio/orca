import { defineFixture } from '../../../component-fixtures/component-fixture'
import { fixtureCos } from '../../../component-fixtures/fixture-bot-panel'
import { usePluginPanelsStore } from '@/store/plugins/catalog/plugin-contribution-catalog'
import { buildPluginPanelShellHtml } from '../../../../../shared/plugins/frames/plugin-panel-shell'
import type { BotChannelCatalogEntry } from '@/lib/bot-channel-state'
import { BotPluginChannelPanel } from './BotPluginChannelPanel'

const pluginKey = 'samples.channel'
const panelId = 'settings'
const channel: BotChannelCatalogEntry = {
  source: 'testchan',
  displayName: 'Test channel',
  pluginKey,
  settingsPanelId: panelId,
  capabilities: { outbox: true, leaveThread: true, askerImages: false, itemTopics: false }
}

export const narrowLongSettings = defineFixture({
  width: 360,
  setup() {
    usePluginPanelsStore.getState().setPlugins([
      {
        pluginKey,
        consentFingerprint: 'fixture',
        name: 'Channel',
        version: '1.0.0',
        publisher: 'samples',
        status: 'idle',
        needsReconsent: false,
        isDev: false,
        official: false,
        bundled: false,
        capabilities: [],
        panels: [{ id: panelId, title: 'Settings', tabKey: `plugin:${pluginKey}/${panelId}` }],
        commands: [],
        hasWorker: true,
        restarts: 0
      }
    ])
    window.api = {
      ...window.api,
      plugins: {
        ...window.api.plugins,
        readPanelEntry: async () => ({
          html: buildPluginPanelShellHtml(
            '<body style="margin:0;padding:12px;color:var(--orca-foreground);background:var(--orca-background)"><div style="height:1200px;box-sizing:border-box;border:1px solid var(--orca-border);display:flex;align-items:end">Settings bottom</div></body>'
          ),
          sessionToken: 'fixture'
        })
      }
    }
  },
  render: () => <BotPluginChannelPanel bot={fixtureCos} channel={channel} />,
  async interact(frame) {
    // The sandbox reports its size asynchronously after the host handshake.
    for (let i = 0; i < 120; i++) {
      if ((frame.querySelector('iframe')?.clientHeight ?? 0) >= 1224) {
        return
      }
      await new Promise((resolve) => requestAnimationFrame(resolve))
    }
    throw new Error('Settings did not expand to the end of the document')
  }
})
