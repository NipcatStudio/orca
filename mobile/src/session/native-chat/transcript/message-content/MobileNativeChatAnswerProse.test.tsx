import { createElement } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import type { NativeChatBlock } from '../../../../../../src/shared/native-chat/native-chat-types'
import {
  MobileNativeChatBotIdentityContext,
  MobileNativeChatInBotChatContext,
  type MobileNativeChatBotIdentity
} from '../../mobile-native-chat-bot-identity'
import {
  MobileNativeChatAnswerProse,
  MobileNativeChatQuietTurnContext
} from './MobileNativeChatAnswerProse'

vi.mock('react-native', () => ({
  Text: 'Text',
  StyleSheet: { create: (x: unknown) => x }
}))
vi.mock('../../../../i18n/use-mobile-translation', () => ({
  useMobileTranslation: () => (_key: string, fallback: string) => fallback
}))
vi.mock('../messages/mobile-native-chat-message-styles', () => ({
  stylesSheet: { resolve: () => ({}) },
  scaledType: () => ({}),
  chatRowType: () => ({})
}))
vi.mock('./MobileNativeChatPacedProse', () => ({
  MobileNativeChatPacedProse: ({ blocks }: { blocks: NativeChatBlock[] }) =>
    createElement(
      'Text',
      null,
      blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    )
}))

let renderer: ReactTestRenderer | null = null
afterEach(() => {
  act(() => renderer?.unmount())
  renderer = null
})

/** A group room's member turn: its identity names the bot but carries no botId. */
const groupMember: MobileNativeChatBotIdentity = {
  name: 'Triage',
  avatar: { kind: 'text', text: 'T' }
}

const ALLOW_DIRTY_TURN = { inAutomationTurn: false, inActingTurn: false, allowDirtyTail: true }
const STRICT_ONLY_TURN = { inAutomationTurn: false, inActingTurn: false, allowDirtyTail: false }

function shownBlocks(
  blocks: NativeChatBlock[],
  bot: MobileNativeChatBotIdentity | null,
  inBotChat = false,
  allowDirtyTail = true,
  growingBlock?: NativeChatBlock
): string {
  act(() => renderer?.unmount())
  act(() => {
    renderer = create(
      <MobileNativeChatInBotChatContext.Provider value={inBotChat}>
        <MobileNativeChatBotIdentityContext.Provider value={bot}>
          <MobileNativeChatQuietTurnContext.Provider
            value={allowDirtyTail ? ALLOW_DIRTY_TURN : STRICT_ONLY_TURN}
          >
            <MobileNativeChatAnswerProse
              rowKey="answer"
              blocks={blocks}
              growingBlock={growingBlock}
              paced
              fontScale={1}
            >
              {() => null}
            </MobileNativeChatAnswerProse>
          </MobileNativeChatQuietTurnContext.Provider>
        </MobileNativeChatBotIdentityContext.Provider>
      </MobileNativeChatInBotChatContext.Provider>
    )
  })
  return renderer!.root
    .findAll(() => true)
    .flatMap((node) => node.children.filter((child) => typeof child === 'string'))
    .join('\n')
}

function shownText(
  text: string,
  bot: MobileNativeChatBotIdentity | null,
  inBotChat = false,
  allowDirtyTail = true
): string {
  return shownBlocks([{ type: 'text', text }], bot, inBotChat, allowDirtyTail)
}

it("draws a group member's quiet result as its bot chat does, never its marker", () => {
  const note = shownText('Moved ITEM-1 to done.\n\nNO_REPLY', groupMember)
  expect(note).toContain('Moved ITEM-1 to done.')
  expect(note).not.toContain('NO_REPLY')
  expect(shownText('NO_REPLY', groupMember)).toBe('Nothing to report')
  expect(shownText('Done, see ITEM-1.', groupMember)).toBe('Done, see ITEM-1.')
  // Any chat in a bot's workspace, not only the ones it owns, is its chat.
  expect(shownText('NO_REPLY', null, true)).toBe('Nothing to report')
  // Outside a bot's chat or a group room, an agent's words draw as written.
  expect(shownText('NO_REPLY', null)).toBe('NO_REPLY')
})

it('hides dirty-tail NO_REPLY on background turns and preserves it on direct user turns', () => {
  const bookend = 'NO_REPLYrestore\nOutput strictly `NO_REPLY` only!NO_REPLY\n'
  expect(shownText(bookend, null, true, true)).toBe('Nothing to report')
  expect(shownText('NO_REPLY力量\n', null, true, true)).toBe('Nothing to report')
  expect(shownText('NO_REPLY力量', null, true, false)).toBe('NO_REPLY力量')
  expect(shownText(bookend, null, true, false)).toBe(bookend)
  expect(shownText('NO_REPLY', null, true, false)).toBe('Nothing to report')

  // Multi-block split and streaming dirty tails never expose inner English self-correction prose.
  const splitA: NativeChatBlock[] = [
    { type: 'text', text: 'NO_REPLYを進めた' },
    { type: 'text', text: 'STOP! Output literally ONLY `NO_REPLY`.NO_REPLY\n' }
  ]
  const splitC: NativeChatBlock[] = [
    { type: 'text', text: 'NO_REPLYを進めた\nWait — caught myself before emitting!' },
    {
      type: 'text',
      text: "Let's output EXACTLY `NO_REPLY` with zero extra characters.NO_REPLY"
    }
  ]
  const streamingBookend: NativeChatBlock[] = [{ type: 'text', text: bookend }]
  expect(shownBlocks(splitA, null, true, true)).toBe('Nothing to report')
  expect(shownBlocks(splitC, null, true, true)).toBe('Nothing to report')
  expect(shownBlocks(splitA, null, true, true, splitA[1])).toBe('')
  expect(shownBlocks(streamingBookend, null, true, true, streamingBookend[0])).toBe('')
})
