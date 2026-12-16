import { AlertCircle, ChevronDown, ChevronRight } from 'lucide-react'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { useTranslate } from '@/i18n/use-translate'
import { BOT_AGENTS, isBotAgent } from '../../../../shared/bot-types'
import { botAgentLabel } from './bot-presentation'

export function formatLaneEngineSummary(agentId: string, modelId?: string | null): string {
  const label = isBotAgent(agentId) ? botAgentLabel(agentId) : agentId
  const trimmedModel = modelId?.trim()
  return trimmedModel ? `${label} (${trimmedModel})` : label
}

export function BotLaneDefaultsSection({
  defaultsOpen,
  onToggleOpen,
  agent,
  onAgentChange,
  model,
  onModelChange,
  worktreeSelector,
  onWorktreeSelectorChange,
  hasEngineDrift,
  activeSessionBusy = false,
  activeEngineLabel,
  configuredEngineLabel,
  resetIfChanged,
  onResetIfChangedChange,
  saving
}: {
  defaultsOpen: boolean
  onToggleOpen: () => void
  agent: string
  onAgentChange: (value: string) => void
  model: string
  onModelChange: (value: string) => void
  worktreeSelector: string
  onWorktreeSelectorChange: (value: string) => void
  hasEngineDrift: boolean
  activeSessionBusy?: boolean
  activeEngineLabel: string | null
  configuredEngineLabel: string
  resetIfChanged: boolean
  onResetIfChangedChange: (value: boolean) => void
  saving: boolean
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        aria-expanded={defaultsOpen}
        onClick={onToggleOpen}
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
              onValueChange={(value) => onAgentChange(value === '__inherit__' ? '' : value)}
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
              onChange={(event) => onModelChange(event.target.value)}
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
              onChange={(event) => onWorktreeSelectorChange(event.target.value)}
            />
          </div>
        </div>
      ) : null}
      {hasEngineDrift && activeEngineLabel ? (
        <div
          role="status"
          data-testid="lane-engine-drift-notice"
          className="flex flex-col gap-2 rounded-md border border-border bg-muted/50 px-3 py-2.5 text-xs"
        >
          <div className="flex items-start gap-2 text-foreground">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <p className="min-w-0 leading-relaxed">
              {t(
                'bots.lanes.dialog.engineDriftNotice',
                'Active session is running on {{active}} (lane default: {{configured}}).',
                { active: activeEngineLabel, configured: configuredEngineLabel }
              )}
            </p>
          </div>
          <label className="flex items-center gap-2 pl-5.5 text-muted-foreground hover:text-foreground">
            <Checkbox
              checked={resetIfChanged}
              disabled={saving}
              onCheckedChange={(value) => onResetIfChangedChange(value === true)}
            />
            <span className="min-w-0">
              {t(
                'bots.lanes.dialog.engineDriftSwitch',
                'Start a new session on lane defaults when saving'
              )}
            </span>
          </label>
          {activeSessionBusy ? (
            <p
              data-testid="lane-engine-drift-busy-hint"
              className="pl-5.5 text-2xs leading-relaxed text-muted-foreground"
            >
              {t(
                'bots.lanes.dialog.engineDriftBusyHint',
                'Active session is currently running; saving keeps the running turn alive and applies the new defaults on the next reset.'
              )}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
