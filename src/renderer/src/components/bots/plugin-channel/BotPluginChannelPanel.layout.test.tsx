// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Bot } from '../../../../../shared/bot-types'
import type { BotChannelCatalogEntry } from '@/lib/bot-channel-state'

vi.mock('../../plugins/frames/use-plugin-frame-entry', () => ({
  usePluginFrameEntry: () => ({
    entry: { status: 'ready', html: '<p>settings</p>', sessionToken: null, revision: 1 },
    markUnresponsive: () => {},
    remountGone: () => {}
  })
}))
vi.mock('../../plugins/frames/use-plugin-frame-host', () => ({
  usePluginFrameHost: () => ({ onFrameLoad: () => {} })
}))
vi.mock('../../plugins/frames/plugin-frame-element', () => ({
  usablePluginFrameGuest: () => null,
  PluginFrameView: () => null
}))
vi.mock('../../plugins/frames/plugin-panel-design-token-css', () => ({
  fillPluginPanelShell: (html: string) => html
}))
vi.mock('../../plugins/page/PluginContributionActionPanel', () => ({
  openPluginPanelFromSettings: () => {}
}))
vi.mock('@/store/plugins/catalog/plugin-contribution-catalog', () => ({
  usePluginPanels: () => []
}))
vi.mock('@/i18n/use-translate', () => ({
  useTranslate: () => (_key: string, fallback?: string) => fallback ?? _key
}))

import { BotPluginChannelPanel } from './BotPluginChannelPanel'

afterEach(cleanup)

it('lets the embedded plugin settings frame fill the panel height instead of clipping', () => {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the panel reads only the bot id and the channel's plugin keys.
  const bot = { id: 'bot-1', name: 'Builder' } as unknown as Bot
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the panel reads only the channel's plugin keys.
  const channel = {
    source: 'testchan',
    settingsPanelId: 'settings',
    pluginKey: 'acme.channel'
  } as unknown as BotChannelCatalogEntry
  const { container } = render(<BotPluginChannelPanel bot={bot} channel={channel} />)
  const panel = container.firstElementChild
  expect(panel?.className).toContain('flex')
  expect(panel?.className).toContain('flex-col')
  expect(panel?.className).toContain('h-[30rem]')
})
