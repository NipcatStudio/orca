import type { ComponentProps } from 'react'
import { ItemStatusPill, useSessionBotItems } from '../../bots/items/ItemStatusPill'
import { NativeChatSessionStatusBar } from './NativeChatSessionStatusBar'

export function NativeChatBotItemStatusBar({
  pane,
  bot
}: {
  pane: ComponentProps<typeof NativeChatSessionStatusBar>['pane']
  bot: Parameters<typeof useSessionBotItems>[0]
}) {
  const items = useSessionBotItems(bot, pane.sessionId)
  return (
    <NativeChatSessionStatusBar
      pane={pane}
      leading={bot && items.length > 0 ? <ItemStatusPill bot={bot} items={items} /> : null}
    />
  )
}
