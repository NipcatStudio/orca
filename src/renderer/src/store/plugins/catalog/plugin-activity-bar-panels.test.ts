import { expect, it } from 'vitest'
import type {
  PluginHostListEntry,
  PluginHostPanel
} from '../../../../../shared/plugins/plugin-list-entry'
import {
  collectActivePluginPanels,
  collectActivityBarPluginPanels
} from './plugin-contribution-catalog'

function panel(id: string, ui: PluginHostPanel['ui']): PluginHostPanel {
  return { id, title: id, tabKey: `plugin:acme.channel/${id}`, ui }
}

function plugin(overrides: Partial<PluginHostListEntry> = {}): PluginHostListEntry {
  return {
    pluginKey: 'acme.channel',
    consentFingerprint: null,
    name: 'Channel',
    version: '1.0.0',
    publisher: 'acme',
    status: 'running',
    needsReconsent: false,
    isDev: false,
    official: false,
    bundled: false,
    capabilities: [],
    commands: [],
    hasWorker: true,
    restarts: 0,
    panels: [],
    ...overrides
  }
}

it('hides html panels bound as local-channel settings from the activity bar', () => {
  const installed = plugin({
    panels: [
      panel('settings', 'html'),
      panel('viewer', 'html'),
      panel('components-settings', 'components')
    ],
    localChannels: [
      { source: 'testchan', displayName: 'Test channel', settingsPanelId: 'settings' },
      {
        source: 'otherchan',
        displayName: 'Other channel',
        settingsPanelId: 'components-settings'
      }
    ]
  })
  const panels = collectActivePluginPanels([installed])
  expect(panels.map((entry) => entry.id)).toEqual(['settings', 'viewer', 'components-settings'])
  expect(collectActivityBarPluginPanels(panels, [installed]).map((entry) => entry.id)).toEqual([
    'viewer',
    'components-settings'
  ])
})
