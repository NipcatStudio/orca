// Pure menu and restore-request logic for archived mobile bot chats.
import {
  botChatOffersDelete,
  type BotChatTreeChat
} from '../../../../src/shared/bots/chat-tree/bot-chat-tree'

export type MobileBotChatMenuAction = {
  kind: 'open' | 'restore' | 'delete'
  label: string
  destructive?: true
  onPress: () => void
}

export function mobileBotChatMenuActions(input: {
  chat: BotChatTreeChat
  onOpen: () => void
  onDelete?: (chat: BotChatTreeChat) => void
  onRestore?: () => void
  translate: (key: string, fallback: string) => string
}): MobileBotChatMenuAction[] {
  const { chat, onOpen, onDelete, onRestore, translate } = input
  const actions: MobileBotChatMenuAction[] = [
    { kind: 'open', label: translate('bots.chats.open', 'Open'), onPress: onOpen }
  ]
  if (chat.archived && onRestore) {
    actions.push({
      kind: 'restore',
      label: translate('bots.chats.restore', 'Restore chat'),
      onPress: onRestore
    })
  }
  if (onDelete && botChatOffersDelete(chat)) {
    actions.push({
      kind: 'delete',
      label: translate('bots.chats.delete', 'Delete chat'),
      destructive: true,
      onPress: () => onDelete(chat)
    })
  }
  return actions
}

export function mobileBotChatMenuOffered(actions: readonly MobileBotChatMenuAction[]): boolean {
  return actions.some((action) => action.kind !== 'open')
}

export function restoreMobileBotChat<Result>(
  send: (
    method: string,
    params: unknown,
    timeoutMs: number,
    options: { failWhenDisconnected: boolean }
  ) => Promise<Result>,
  botId: string,
  chatId: string
): Promise<Result> {
  return send('bots.chats.restore', { botId, chatId }, 30_000, { failWhenDisconnected: true })
}
