import { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { useTranslate } from '@/i18n/use-translate'
import { callBotRpc } from '@/lib/bot-hosts'
import type { Bot } from '../../../../../shared/bot-types'
import type {
  BotItem,
  BotItemExternalSync as SyncPolicy
} from '../../../../../shared/bots/bot-items'
import { botItemSyncOptions } from '../../../../../shared/bots/bot-item-sync-options'
import { botErrorMessage } from '../bot-presentation'
import { rereadBotItemView } from './use-bot-item-view'

export function BotItemExternalSync({
  bot,
  item,
  lane,
  channels
}: {
  bot: Bot
  item: BotItem
  lane: BotItem['lane']
  channels: string
}) {
  const t = useTranslate()
  const [busy, setBusy] = useState(false)
  const value = item.externalSync ?? 'inherit'
  const { status, enabled, choices } = botItemSyncOptions(value, lane, channels, t)
  const save = async (externalSync: SyncPolicy) => {
    if (busy || value === externalSync) {
      return
    }
    setBusy(true)
    try {
      await callBotRpc(bot, 'bots.items.owner.externalSync', {
        botId: bot.id,
        item: item.uid,
        expectedVersion: item.version,
        externalSync
      })
    } catch (error) {
      toast.error(botErrorMessage(error))
    }
    setBusy(false)
    rereadBotItemView(bot, item.uid)
  }
  const label = t('bots.items.sync.pill', 'Sync: {{status}}', { status })
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="secondary-pill"
          size="pill"
          disabled={busy}
          aria-label={label}
          className="ml-2 h-6 shrink-0"
        >
          <RefreshCw className={enabled ? 'size-3 text-status-success' : 'size-3'} />
          <span className="whitespace-nowrap @max-xs/pins:hidden">{label}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuRadioGroup value={value}>
          {choices.map((choice) => (
            <DropdownMenuRadioItem
              key={choice.value}
              value={choice.value}
              indicator="check"
              disabled={busy}
              onSelect={() => void save(choice.value)}
              className="h-auto"
            >
              <span className="flex min-w-0 flex-col gap-0.5 py-1">
                <span>{choice.label}</span>
                <span className="whitespace-normal text-xs wrap-anywhere text-muted-foreground">
                  {choice.hint}
                </span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
