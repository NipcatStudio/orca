import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { useTranslate } from '@/i18n/use-translate'
import { BOT_AGENTS, type Bot } from '../../../../shared/bot-types'
import type { BotChatTreeChat } from '../../../../shared/bots/bot-chat-tree'
import { suggestBotLaneSlug } from '../../../../shared/bots/bot-lane-chat-membership'
import type { BotLane, BotLaneView } from '../../../../shared/bots/bot-lanes'
import { botAgentLabel, botErrorMessage } from './bot-presentation'
import { useItemTopicChannels } from './use-item-topic-channels'
import { createBotLaneRpc, updateBotLaneRpc } from './use-bot-lanes'

export type BotLaneDialogMode =
  | { kind: 'create' }
  | { kind: 'promote'; chat: BotChatTreeChat }
  | { kind: 'edit'; lane: BotLaneView }

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function BotLaneDialog({
  bot,
  mode,
  onClose,
  onCreated
}: {
  bot: Bot
  mode: BotLaneDialogMode
  onClose: () => void
  onCreated?: (lane: BotLane) => void
}): React.JSX.Element {
  const t = useTranslate()
  const { supported, names } = useItemTopicChannels(bot)
  const [externalSyncDefault, setExternalSyncDefault] = useState(
    mode.kind === 'edit' && mode.lane.externalSyncDefault === true
  )

  const initialName =
    mode.kind === 'edit' ? mode.lane.name : mode.kind === 'promote' ? mode.chat.title : ''
  const initialSlug =
    mode.kind === 'edit'
      ? mode.lane.slug
      : mode.kind === 'promote'
        ? suggestBotLaneSlug(mode.chat.title, mode.chat.chatId)
        : ''
  const initialPurpose = mode.kind === 'edit' ? mode.lane.purpose : ''
  const initialCharter = mode.kind === 'edit' ? (mode.lane.charter ?? '') : ''
  const initialDefaults = mode.kind === 'edit' ? mode.lane.defaults : undefined

  const [name, setName] = useState(initialName)
  const [slug, setSlug] = useState(initialSlug)
  const [slugEdited, setSlugEdited] = useState(mode.kind === 'edit')
  const [purpose, setPurpose] = useState(initialPurpose)
  const [charter, setCharter] = useState(initialCharter)
  const [defaultsOpen, setDefaultsOpen] = useState(
    Boolean(initialDefaults?.agent || initialDefaults?.model || initialDefaults?.worktreeSelector)
  )
  const [agent, setAgent] = useState(initialDefaults?.agent ?? '')
  const [model, setModel] = useState(initialDefaults?.model ?? '')
  const [worktreeSelector, setWorktreeSelector] = useState(initialDefaults?.worktreeSelector ?? '')
  const [migrateOpenItems, setMigrateOpenItems] = useState(mode.kind === 'promote')
  const [submitted, setSubmitted] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (mode.kind === 'create' && !slugEdited) {
      setSlug(name.trim() ? suggestBotLaneSlug(name) : '')
    }
  }, [mode.kind, name, slugEdited])

  const trimmedName = name.trim()
  const trimmedSlug = slug.trim()
  const trimmedPurpose = purpose.trim()
  const nameInvalid = submitted && !trimmedName
  const slugInvalid =
    submitted &&
    mode.kind !== 'edit' &&
    (!trimmedSlug || trimmedSlug === 'home' || !SLUG_RE.test(trimmedSlug))
  const purposeInvalid = submitted && !trimmedPurpose

  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    setSubmitted(true)
    if (!trimmedName || !trimmedPurpose) {
      return
    }
    if (
      mode.kind !== 'edit' &&
      (!trimmedSlug || trimmedSlug === 'home' || !SLUG_RE.test(trimmedSlug))
    ) {
      return
    }
    const defaults = {
      ...(agent.trim() ? { agent: agent.trim() } : {}),
      ...(model.trim() ? { model: model.trim() } : {}),
      ...(worktreeSelector.trim() ? { worktreeSelector: worktreeSelector.trim() } : {})
    }
    const hasDefaults = Object.keys(defaults).length > 0
    setSaving(true)
    try {
      if (mode.kind === 'edit') {
        await updateBotLaneRpc(bot, mode.lane.slug, {
          name: trimmedName,
          purpose: trimmedPurpose,
          ...(supported ? { externalSyncDefault } : {}),
          charter: charter.trim() || undefined,
          ...(hasDefaults ? { defaults } : {})
        })
      } else {
        const created = await createBotLaneRpc(bot, {
          slug: trimmedSlug,
          name: trimmedName,
          purpose: trimmedPurpose,
          ...(supported ? { externalSyncDefault } : {}),
          ...(charter.trim() ? { charter: charter.trim() } : {}),
          ...(hasDefaults ? { defaults } : {}),
          ...(mode.kind === 'promote' ? { fromChat: mode.chat.chatId, migrateOpenItems } : {})
        })
        onCreated?.(created)
      }
      onClose()
    } catch (error) {
      toast.error(botErrorMessage(error))
    }
    setSaving(false)
  }

  const title =
    mode.kind === 'edit'
      ? t('bots.lanes.dialog.editTitle', 'Edit lane')
      : mode.kind === 'promote'
        ? t('bots.lanes.dialog.promoteTitle', 'Promote chat to lane')
        : t('bots.lanes.dialog.createTitle', 'New lane')
  const description =
    mode.kind === 'edit'
      ? t(
          'bots.lanes.dialog.editDescription',
          'Update the persistent charter and defaults for this lane.'
        )
      : mode.kind === 'promote'
        ? t(
            'bots.lanes.dialog.promoteDescription',
            'Turn this conversation into a pinned lane with a durable charter.'
          )
        : t(
            'bots.lanes.dialog.createDescription',
            'Create a pinned lane for a long-running workstream.'
          )

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="max-w-md">
        <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-3.5">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="lane-name" variant="dialog-field">
                {t('bots.lanes.dialog.name', 'Name')}
              </Label>
              <Input
                id="lane-name"
                autoFocus
                value={name}
                aria-invalid={nameInvalid}
                placeholder={t('bots.lanes.dialog.namePlaceholder', 'Orca Tools')}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="lane-slug" variant="dialog-field">
                {t('bots.lanes.dialog.slug', 'Slug')}
              </Label>
              <Input
                id="lane-slug"
                variant="code"
                value={slug}
                disabled={mode.kind === 'edit'}
                aria-invalid={slugInvalid}
                placeholder={t('bots.lanes.dialog.slugPlaceholder', 'orca-tools')}
                onChange={(event) => {
                  setSlugEdited(true)
                  setSlug(event.target.value)
                }}
              />
              {slugInvalid ? (
                <p className="text-2xs text-destructive">
                  {t(
                    'bots.lanes.dialog.slugHint',
                    'Use lowercase letters, numbers, and hyphens (not "home").'
                  )}
                </p>
              ) : null}
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="lane-purpose" variant="dialog-field">
                {t('bots.lanes.dialog.purpose', 'Purpose')}
              </Label>
              <Input
                id="lane-purpose"
                value={purpose}
                aria-invalid={purposeInvalid}
                placeholder={t(
                  'bots.lanes.dialog.purposePlaceholder',
                  'One-line scope for this lane'
                )}
                onChange={(event) => setPurpose(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="lane-charter" variant="dialog-field">
                {t('bots.lanes.dialog.charter', 'Charter (optional)')}
              </Label>
              <Textarea
                id="lane-charter"
                rows={3}
                value={charter}
                placeholder={t(
                  'bots.lanes.dialog.charterPlaceholder',
                  'Persistent instructions injected on start and reset'
                )}
                onChange={(event) => setCharter(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                aria-expanded={defaultsOpen}
                onClick={() => setDefaultsOpen((open) => !open)}
                className="flex items-center gap-1 self-start text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                {defaultsOpen ? (
                  <ChevronDown className="size-3.5" />
                ) : (
                  <ChevronRight className="size-3.5" />
                )}
                <span>{t('bots.lanes.dialog.defaults', 'Session defaults')}</span>
              </button>
              {defaultsOpen ? (
                <div className="grid grid-cols-1 gap-2 rounded-md border border-border p-2.5">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="lane-agent" variant="settings">
                      {t('bots.lanes.dialog.agent', 'Default agent')}
                    </Label>
                    <Select
                      value={agent || '__inherit__'}
                      onValueChange={(v) => setAgent(v === '__inherit__' ? '' : v)}
                    >
                      <SelectTrigger id="lane-agent" size="sm">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__inherit__">
                          {t('bots.lanes.dialog.inheritAgent', 'Inherit bot default')}
                        </SelectItem>
                        {BOT_AGENTS.map((entry) => (
                          <SelectItem key={entry} value={entry}>
                            {botAgentLabel(entry)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="lane-model" variant="settings">
                      {t('bots.lanes.dialog.model', 'Default model')}
                    </Label>
                    <Input
                      id="lane-model"
                      density="compact"
                      value={model}
                      placeholder={t('bots.lanes.dialog.modelPlaceholder', 'Inherit bot default')}
                      onChange={(event) => setModel(event.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="lane-worktree" variant="settings">
                      {t('bots.lanes.dialog.worktree', 'Default workspace')}
                    </Label>
                    <Input
                      id="lane-worktree"
                      density="compact"
                      value={worktreeSelector}
                      placeholder={t(
                        'bots.lanes.dialog.worktreePlaceholder',
                        'Optional branch or worktree selector'
                      )}
                      onChange={(event) => setWorktreeSelector(event.target.value)}
                    />
                  </div>
                </div>
              ) : null}
            </div>
            {supported && (
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={externalSyncDefault}
                  disabled={saving}
                  onCheckedChange={(value) => setExternalSyncDefault(value === true)}
                />
                <span className="min-w-0 wrap-anywhere">
                  {names
                    ? t(
                        'bots.lanes.dialog.syncNamed',
                        'Sync new items to {{channels}} by default',
                        { channels: names }
                      )
                    : t('bots.lanes.dialog.sync', 'Sync new items to external channels by default')}
                </span>
              </label>
            )}
            {mode.kind === 'promote' ? (
              <label className="flex items-center gap-2 text-[13px]">
                <Checkbox
                  checked={migrateOpenItems}
                  onCheckedChange={(value) => setMigrateOpenItems(value === true)}
                />
                <span>
                  {t(
                    'bots.lanes.dialog.migrateItems',
                    'Move open items from this chat to the lane'
                  )}
                </span>
              </label>
            ) : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? <Loader2 className="size-4 animate-spin" /> : null}
              {mode.kind === 'edit'
                ? t('common.save', 'Save')
                : mode.kind === 'promote'
                  ? t('bots.lanes.dialog.promote', 'Promote')
                  : t('bots.lanes.dialog.create', 'Create lane')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
