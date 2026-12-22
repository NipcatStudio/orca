import { useState } from 'react'
import type { Bot } from '../../../../src/shared/bot-types'
import type { PhoneBot } from '../core/host-bots-operations'
import { CircleStop, Layers, RefreshCw } from 'lucide-react-native'
import type { BotItem, BotItemExternalSync } from '../../../../src/shared/bots/items/bot-items'
import { botItemSyncOptions } from '../../../../src/shared/bots/bot-item-sync-options'
import { ListRow } from '../../components/list/ListRow'
import { ActionSheetModal } from '../../components/sheets/ActionSheetModal'
import { useMobileTranslation } from '../../i18n/use-mobile-translation'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import { setBotItemExternalSync } from './bot-item-operations'

const icons = { on: RefreshCw, inherit: Layers, off: CircleStop }

export type ItemPageBot = Pick<
  PhoneBot,
  | 'id'
  | 'name'
  | 'folderWorkspaceId'
  | 'agent'
  | 'avatar'
  | 'avatarColor'
  | 'avatarOutfit'
  | 'itemTopicChannels'
> &
  Pick<Bot, 'shareViewer'>

type SyncProps = {
  client: RpcClient | null
  item: BotItem
  disabled: boolean
  refresh: () => void
  showToast: (message: string) => void
}

export function mobileBotItemSyncRow(bot: ItemPageBot, itemKey: string, props: SyncProps) {
  if (props.item.owner.botId !== bot.id || !bot.itemTopicChannels?.length) {
    return null
  }
  const channels = bot.itemTopicChannels.map((channel) => channel.displayName).join(', ')
  return <MobileBotItemSync key={itemKey} {...props} channels={channels} />
}

function MobileBotItemSync({
  client,
  item,
  channels,
  disabled,
  refresh,
  showToast
}: SyncProps & { channels: string }) {
  const t = useMobileTranslation()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const value = item.externalSync ?? 'inherit'
  const { status, choices } = botItemSyncOptions(value, item.lane, channels, t)
  const title = t('bots.items.sync.title', 'External sync')
  const save = async (next: BotItemExternalSync) => {
    if (!client || busy || disabled || next === value) {
      return
    }
    setBusy(true)
    try {
      const result = await setBotItemExternalSync(client, item, next)
      if (result.kind !== 'done') {
        showToast(
          result.kind === 'refused'
            ? result.message
            : t('bots.items.sync.failed', 'Couldn’t confirm sync settings.')
        )
      }
    } finally {
      refresh()
      setBusy(false)
    }
  }
  return (
    <>
      <ListRow
        title={title}
        subtitle={channels}
        value={status}
        picker
        disabled={!client || disabled || busy}
        onPress={() => setOpen(true)}
      />
      <ActionSheetModal
        visible={open}
        title={title}
        onClose={() => setOpen(false)}
        actions={choices.map((choice) => ({
          id: choice.value,
          label: choice.label,
          hint: choice.hint,
          icon: icons[choice.value],
          checked: choice.value === value,
          disabled: disabled || busy || !client,
          onPress: () => void save(choice.value)
        }))}
      />
    </>
  )
}
