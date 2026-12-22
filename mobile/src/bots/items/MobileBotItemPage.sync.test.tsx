import { createElement, type ReactNode } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import { makeTestBotItem } from '../../../../src/shared/bots/items/bot-item.test-fixture'
import { makeTestBot } from '../../../../src/shared/bots/core/bot.test-fixture'
import { useRouteCapability } from '../../worktree/execution-hosts/use-route-capability'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import { MobileBotItemPage } from './MobileBotItemPage'

vi.mock('react-native', () => ({ ScrollView: 'ScrollView', Text: 'Text', View: 'View' }))
vi.mock('lucide-react-native', () => ({
  House: 'House',
  MessageSquare: 'MessageSquare',
  Layers: 'Layers',
  RefreshCw: 'RefreshCw',
  CircleStop: 'CircleStop'
}))
vi.mock('../../theme/use-mobile-color-scheme', () => ({ useMobileColors: () => ({}) }))
vi.mock('../../theme/themed-styles', () => ({ useThemedStyles: () => ({}) }))
vi.mock('./MobileBotItemPage.styles', () => ({ mobileBotItemPageStyles: {} }))
vi.mock('../../i18n/use-mobile-translation', () => ({
  useMobileTranslation: () => (_: string, fallback: string) => fallback,
  useMobileUiLocale: () => 'en'
}))
vi.mock('../../worktree/execution-hosts/use-route-capability', () => ({
  useRouteCapability: vi.fn(() => true)
}))
vi.mock('../../components/list/ListGroup', () => ({ ListGroup: 'Group', SectionHeader: 'Header' }))
vi.mock('../../components/list/ListRow', () => ({ ListRow: 'Row' }))
vi.mock('../../components/list/MobileEdgeFade', () => ({ MobileEdgeFade: () => null }))
vi.mock('../../components/sheets/ActionSheetModal', () => ({ ActionSheetModal: 'Sheet' }))
vi.mock('../../session/native-chat/composer/menus/MobileNativeChatComposerMenuHost', () => ({
  MobileNativeChatComposerMenuHost: 'Host'
}))
vi.mock('../../session/native-chat/lower-region/MobileNativeChatFloatingControls', () => ({
  MobileNativeChatFloatingControls: () => null
}))
vi.mock('../../session/native-chat/links/mobile-native-chat-open-file-context', () => ({
  MobileNativeChatOpenFileContext: 'Links'
}))
vi.mock('../../session/native-chat/composer/drafts/mobile-native-chat-draft-inputs', () => ({
  useMobileNativeChatDraftInputs: () => []
}))
vi.mock('../../platform/keyboard/keyboard-occlusion', () => ({ useKeyboardOcclusion: () => 0 }))
vi.mock('../../hooks/use-now', () => ({ useNow: () => 0 }))
vi.mock('../host-bot-row-facts', () => ({ mobileBotAvatarSource: () => null }))
vi.mock('../core/MobileBotTextButton', () => ({}))
vi.mock('./MobileBotItemPageHeader', () => ({ MobileBotItemPageHeader: () => null }))
vi.mock('./MobileBotItemPageMissing', () => ({}))
vi.mock('./MobileBotItemStepRow', () => ({}))
vi.mock('./MobileBotItemStatusIcon', () => ({ MobileBotItemStatusIcon: () => null }))
vi.mock('./MobileBotItemDescription', () => ({}))
vi.mock('./MobileItemWaitLines', () => ({ ItemWaitChatOpener: 'Opener' }))
vi.mock('./MobileBotItemActivity', () => ({ MobileBotItemActivity: () => null }))
vi.mock('./MobileBotItemCommentBox', () => ({ MobileBotItemCommentBox: () => null }))
vi.mock('./MobileBotItemAskCard', () => ({
  botItemOpenAsk: () => null,
  useMobileBotItemAskSlot: () => ({}),
  MobileBotItemAskStrip: () => null
}))
vi.mock('./MobileBotItemLinks', () => ({
  useMobileBotItemLinks: () => ({ around: (element: ReactNode) => element })
}))
vi.mock('./MobileBotItemSheets', () => ({ botItemChatName: () => 'Home' }))
vi.mock('./use-bot-item-activity-follow', () => ({
  useBotItemActivityFollow: () => ({ tail: {} }),
  useBotItemAnsweredThisVisit: () => ({})
}))
vi.mock('./use-bot-item-page-title-scroll', () => ({ useBotItemPageTitleScroll: () => ({}) }))
vi.mock('./use-phone-bot-item-pending-comments', () => ({
  usePhoneBotItemPendingComments: () => ({ shown: [] })
}))
vi.mock('./bot-item-comment-drafts', () => ({
  botItemCommentDraftKey: () => '',
  useBotItemCommentDraftEmpty: () => true
}))
vi.mock('./use-phone-bot-item-question-steps', () => ({ useBotItemQuestionSteps: () => ({}) }))
vi.mock('./use-phone-bot-item-view', () => ({
  usePhoneBotItemView: () => ({
    item: makeTestBotItem(2, { version: 7, externalSync: 'off' }),
    events: [],
    retry: () => {}
  })
}))

it('keeps sync hidden until both host and bot support it and submits the displayed item version', async () => {
  const sendRequest = vi.fn(async () => ({ id: 'sync', ok: true as const, result: {} }))
  const client: RpcClient = {
    sendRequest,
    subscribe: () => () => {},
    getState: () => 'connected',
    getReconnectAttempt: () => 0,
    getLastConnectedAt: () => null,
    updateTerminalSubscriptionViewport: () => {},
    onStateChange: () => () => {},
    notifyForeground: () => {},
    close: () => {}
  }
  const render = (enabled: boolean) =>
    createElement(MobileBotItemPage, {
      client,
      hostKey: 'local',
      hostName: 'Local',
      hostId: 'local',
      uid: 'uid-2',
      reads: 1,
      online: true,
      stepper: null,
      bot: {
        ...makeTestBot({ id: 'bot-a' }),
        itemTopicChannels: enabled ? [{ source: 'forum', displayName: 'Forum Channel' }] : []
      },
      showToast: vi.fn(),
      onBack: vi.fn(),
      onOpenChat: vi.fn(),
      onOpenWorker: vi.fn(),
      onOpenFile: vi.fn(),
      onCommentBoxHeight: vi.fn(),
      setSheet: vi.fn()
    })
  let tree!: ReactTestRenderer
  act(() => {
    tree = create(render(false))
  })
  try {
    const rows = () => tree.root.findAllByProps({ subtitle: 'Forum Channel' })
    expect(rows()).toHaveLength(0)
    vi.mocked(useRouteCapability).mockReturnValue(false)
    act(() => tree.update(render(true)))
    expect(rows()).toHaveLength(0)
    vi.mocked(useRouteCapability).mockReturnValue(true)
    act(() => tree.update(render(true)))
    act(() => rows()[0]!.props.onPress())
    const sheet = tree.root.findByProps({ visible: true })
    expect(sheet.props.actions.map((action: { checked: boolean }) => action.checked)).toEqual([
      false,
      false,
      true
    ])
    await act(async () => {
      sheet.props.actions[1].onPress()
    })
    expect(sendRequest).toHaveBeenCalledWith(
      'bots.items.owner.externalSync',
      { botId: 'bot-a', item: 'uid-2', expectedVersion: 7, externalSync: 'inherit' },
      expect.objectContaining({ failWhenDisconnected: true })
    )
  } finally {
    act(() => tree.unmount())
  }
})
