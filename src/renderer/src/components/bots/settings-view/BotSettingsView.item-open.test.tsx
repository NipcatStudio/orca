// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Bot } from '#shared/bot-types'
import type { BotRef } from '@/lib/bot-hosts'
import { TooltipProvider } from '@/components/ui/tooltip'
import { BotConnectorPageSection } from '../../settings/bots/BotConnectorPageSection'
import {
  botConnectorRowKey,
  openBotConnectorPage,
  useBotConnectorPage
} from '../../../lib/bots/settings/bot-connector-page'
import {
  hasPendingBotItemOpenRequest,
  openBotItem,
  useBotItemOpenRequest
} from '../items/opening/bot-item-open'
import { type BotSettingsLeaveGuard, useBotSettingsLeaveGuard } from './bot-settings-leave-guard'
import {
  readBotSettingsPlace,
  setBotSettingsPlace
} from '../../../lib/bots/settings/bot-settings-place'
import { BotSettingsView } from './BotSettingsView'

const guard = vi.hoisted((): { current: BotSettingsLeaveGuard | null } => ({ current: null }))

vi.mock('@/store', () => ({
  useAppStore: {
    subscribeKeys: () => () => {},
    getState: () => ({
      isNavigatingHistory: false,
      activeWorktreeId: null,
      recordViewVisit: () => {},
      setRightSidebarTab: () => {},
      setRightSidebarOpen: () => {}
    })
  }
}))
vi.mock('@/lib/bot-host-views', () => ({ useBotHostOffline: () => false }))
vi.mock('../../settings/bots/use-bot-home-file', () => ({ useBotHome: () => null }))
vi.mock('./BotComputerPage', () => ({ useBotComputerName: () => 'Mac' }))
vi.mock('./use-bot-picture-paste', () => ({ useBotPicturePaste: () => () => {} }))
vi.mock('./BotSettingsRoot', () => ({ BotSettingsRoot: () => null }))
vi.mock('./BotSettingsSubpage', () => ({
  BotSettingsSubpage: ({ place }: { place: { page: string } }) => {
    useBotSettingsLeaveGuard(guard.current)
    return place.page === 'connectors' ? <Connectors /> : null
  }
}))

// oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the view reads only these fields with its hooks mocked.
const bot = { id: 'bot-a', hostId: 'local', name: 'Ada' } as Bot
const otherBot: BotRef = { hostId: 'local', id: 'bot-b' }

function Connectors(): React.JSX.Element {
  const page = useBotConnectorPage(bot, [{ key: 'sample' }], [])
  return (
    <BotConnectorPageSection page={page}>
      {page ? <button type="button">Detail</button> : null}
    </BotConnectorPageSection>
  )
}

// The Activity tabs that would take each ask, so none carries over to the next test.
function TakeAsks(): null {
  useBotItemOpenRequest(bot, () => {})
  useBotItemOpenRequest(otherBot, () => {})
  return null
}

function renderSettings(view: React.JSX.Element) {
  return render(view, { wrapper: TooltipProvider })
}

function renderPanel(): void {
  renderSettings(
    <BotSettingsView
      bot={bot}
      host="panel"
      onExit={() => setBotSettingsPlace('panel', null)}
      onDeleted={() => {}}
    />
  )
}

it('lets the connector detail handle Escape before the full settings page goes back', async () => {
  setBotSettingsPlace('page', { botKey: bot.id, page: 'connectors' })
  openBotConnectorPage(botConnectorRowKey(bot, 'sample'))
  const view = renderSettings(
    <BotSettingsView bot={bot} host="page" onExit={() => {}} onDeleted={() => {}} />
  )
  try {
    const screen = view.getByRole('region')
    const target = view.getByRole('button', { name: 'Detail' })
    fireEvent.keyDown(target, { key: 'Escape', isComposing: true })
    expect(target.isConnected).toBe(true)
    await act(async () => {
      fireEvent.keyDown(target, { key: 'Escape' })
    })
    expect(target.isConnected).toBe(false)
    expect(readBotSettingsPlace('page')?.page).toBe('connectors')
    await act(async () => {
      fireEvent.keyDown(screen, { key: 'Escape' })
    })
    expect(readBotSettingsPlace('page')?.page).toBeNull()
  } finally {
    cleanup()
    openBotConnectorPage(null)
    setBotSettingsPlace('page', null)
  }
})

describe('BotSettingsView in the panel when an item opens for its bot', () => {
  beforeEach(() => {
    guard.current = null
    setBotSettingsPlace('panel', { botKey: 'bot-a', page: 'memory' })
  })
  afterEach(() => {
    cleanup()
    render(<TakeAsks />)
    cleanup()
  })

  it('leaves so the Activity tab can take the item', async () => {
    renderPanel()
    await act(async () => openBotItem(bot, 'item-1'))
    expect(readBotSettingsPlace('panel')).toBeNull()
  })

  it("asks the open subpage's leave guard and stays when it says no", async () => {
    const ask = vi.fn(async () => false)
    guard.current = ask
    setBotSettingsPlace('panel', { botKey: 'bot-a', page: 'soul' })
    renderPanel()
    await act(async () => openBotItem(bot, 'item-2'))
    expect(ask).toHaveBeenCalledTimes(1)
    expect(readBotSettingsPlace('panel')).toEqual({ botKey: 'bot-a', page: 'soul' })
  })

  // The sidebar was closed or on another tab: Open shows the panel, whose settings mount with the ask.
  it('leaves for an ask made before it mounted', async () => {
    openBotItem(bot, 'item-before-mount')
    renderPanel()
    await act(async () => {})
    expect(readBotSettingsPlace('panel')).toBeNull()
  })

  it('drops the ask the user declined, so it neither leaves when it shows again nor opens later', async () => {
    guard.current = async () => false
    setBotSettingsPlace('panel', { botKey: 'bot-a', page: 'soul' })
    renderPanel()
    await act(async () => openBotItem(bot, 'item-declined'))
    expect(hasPendingBotItemOpenRequest(bot)).toBe(false)
    cleanup()
    guard.current = null
    renderPanel()
    await act(async () => {})
    expect(readBotSettingsPlace('panel')).toEqual({ botKey: 'bot-a', page: 'soul' })
  })

  it("stays for another bot's item", async () => {
    renderPanel()
    await act(async () => openBotItem(otherBot, 'item-3'))
    expect(readBotSettingsPlace('panel')).toEqual({ botKey: 'bot-a', page: 'memory' })
  })
})
