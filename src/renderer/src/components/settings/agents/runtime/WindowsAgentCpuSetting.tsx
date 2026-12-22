import { useEffect, useId, useState } from 'react'
import { Cpu } from 'lucide-react'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { WINDOWS_AGENT_CPU_SETTINGS_TARGET_ID } from '@/components/settings/navigation/settings-navigation-types'
import { Input } from '../../../ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../../ui/select'
import { SettingsRow } from '../../form-controls/SettingsFormControls'
import { SettingsGroup } from '../../section-layout/SettingsGroup'
import { SearchableSetting } from '../../section-layout/SearchableSetting'
import {
  getWindowsAgentCpuDescription,
  getWindowsAgentCpuSearchKeywords,
  getWindowsAgentCpuTitle
} from './windows-agent-cpu-copy'
import {
  type WindowsAffinitySettings,
  type WindowsAffinityHost,
  normalizeWindowsCpuAffinityMode,
  parseCpuMaskOrList,
  resolveWindowsCpuAffinity,
  readWindowsCpuAffinityConfig,
  WINDOWS_CPU_AFFINITY_MASK_ENV,
  WINDOWS_CPU_AFFINITY_MODE_ENV
} from '../../../../../../shared/settings/windows-cpu-affinity-policy'

function cpuRanges(indices: number[]): string {
  const ranges: string[] = []
  for (let i = 0; i < indices.length; i++) {
    const start = indices[i]
    while (indices[i + 1] === indices[i] + 1) {
      i++
    }
    ranges.push(indices[i] === start ? String(start) : `${start}–${indices[i]}`)
  }
  return ranges.join(', ')
}

function affinityStatus(
  t: Translate,
  host: WindowsAffinityHost,
  settings: WindowsAffinitySettings
): string {
  const { topology, modeOverride, maskOverride } = host
  if (!topology) {
    return t('settings.windowsCpu.unavailable', 'CPU topology unavailable')
  }
  if (topology.groupCount > 1) {
    return t(
      'settings.windowsCpu.groups',
      'Multiple processor groups detected. Affinity is unavailable.'
    )
  }
  const config = readWindowsCpuAffinityConfig(
    {
      [WINDOWS_CPU_AFFINITY_MODE_ENV]: modeOverride,
      [WINDOWS_CPU_AFFINITY_MASK_ENV]: maskOverride
    },
    settings
  )
  const result = resolveWindowsCpuAffinity(topology, config)
  const domains = t('settings.windowsCpu.domains', 'L3 cache domains detected: {{total}}', {
    total: topology.l3Domains.length
  })
  if (result.mask) {
    return t('settings.windowsCpu.effective', '{{domains}} · CPU {{range}} ({{mask}})', {
      domains,
      range: cpuRanges(result.cpuIndices),
      mask: result.mask
    })
  }
  switch (result.reason) {
    case 'disabled':
      return t('settings.windowsCpu.unrestricted', '{{domains}} · No CPU limit', { domains })
    case 'single-l3-domain':
      return t(
        'settings.windowsCpu.single',
        'Fewer than two L3 domains. Automatic affinity is unavailable.'
      )
    case 'insufficient-non-ccd0-cores':
      return t(
        'settings.windowsCpu.few',
        'Too few CPUs available outside CCD0. No CPU limit applied.'
      )
    case 'no-non-ccd0-cpus-available':
      return t('settings.windowsCpu.none', 'No CPUs available outside CCD0.')
    case 'empty-mask-after-intersection':
      return t('settings.windowsCpu.empty', 'No selected CPUs are available on this device.')
    case 'invalid-custom-mask':
      return t(
        'settings.windowsCpu.pending',
        '{{domains}} · Enter a valid mask to apply a CPU limit.',
        { domains }
      )
    default:
      return t('settings.windowsCpu.unavailable', 'CPU topology unavailable')
  }
}

type Props = {
  settings: WindowsAffinitySettings
  updateSettings: (updates: WindowsAffinitySettings) => void | Promise<void>
}

export function WindowsAgentCpuSetting({ settings, updateSettings }: Props): React.JSX.Element {
  const t = useTranslate()
  const id = useId()
  const [host, setHost] = useState<WindowsAffinityHost>()
  const [draft, setDraft] = useState<string>()
  useEffect(() => {
    void window.api.settings.windowsAgentCpu().then(setHost, () => setHost({ topology: null }))
  }, [])
  const mode = settings.windowsAgentCpuAffinityMode ?? 'disabled'
  const mask = draft ?? settings.windowsAgentCpuAffinityMask ?? ''
  const invalid = parseCpuMaskOrList(mask) === null
  const modeLabel = t('settings.windowsCpu.mode', 'CPU allocation')
  const maskLabel = t('settings.windowsCpu.mask', 'CPU mask')
  const title = getWindowsAgentCpuTitle(t)
  const description = getWindowsAgentCpuDescription(t)
  const override =
    normalizeWindowsCpuAffinityMode(host?.modeOverride?.trim()) ||
    (mode === 'custom-mask' && host?.maskOverride?.trim())
  return (
    <SearchableSetting
      id={WINDOWS_AGENT_CPU_SETTINGS_TARGET_ID}
      title={title}
      description={description}
      keywords={getWindowsAgentCpuSearchKeywords(t)}
    >
      <SettingsGroup
        title={title}
        description={t(
          'settings.windowsCpu.lifetime',
          'Ending a turn alone does not trigger session cleanup. When a session closes, restarts, or times out, Orca tries to stop the processes it manages, even with CPU affinity off. Some child processes may keep running. Start persistent tools outside the session or use a separate service. Manual terminals keep their CPU settings and normal tab cleanup.'
        )}
      >
        <SettingsRow
          label={modeLabel}
          htmlFor={id}
          description={description}
          control={
            <Select
              value={mode}
              onValueChange={(value) => {
                const next = normalizeWindowsCpuAffinityMode(value)
                if (next) {
                  setDraft(undefined)
                  void updateSettings({ windowsAgentCpuAffinityMode: next })
                }
              }}
            >
              <SelectTrigger id={id} aria-label={modeLabel} className="w-72 max-w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="disabled">
                  {t('settings.windowsCpu.disabled', 'Off (default)')}
                </SelectItem>
                <SelectItem value="auto-non-ccd0">
                  {t('settings.windowsCpu.auto', 'Avoid CCD0 (background agents)')}
                </SelectItem>
                <SelectItem value="custom-mask">
                  {t('settings.windowsCpu.custom', 'Custom mask')}
                </SelectItem>
              </SelectContent>
            </Select>
          }
        />
        {mode === 'custom-mask' && (
          <SettingsRow
            label={maskLabel}
            htmlFor={`${id}-mask`}
            description={
              invalid && draft !== undefined ? (
                <span role="alert" id={`${id}-error`} className="text-destructive">
                  {t(
                    'settings.windowsCpu.invalid',
                    'Enter a nonzero hex mask or a CPU range from 0 to 63.'
                  )}
                </span>
              ) : (
                t(
                  'settings.windowsCpu.format',
                  'Use a hex mask or CPU list, e.g. 0xffff0000 or 16-31.'
                )
              )
            }
            control={
              <Input
                id={`${id}-mask`}
                aria-invalid={invalid && draft !== undefined}
                aria-describedby={invalid && draft !== undefined ? `${id}-error` : undefined}
                value={mask}
                variant="code"
                className="w-72 max-w-full"
                spellCheck={false}
                onChange={(event) => setDraft(event.target.value)}
                onBlur={() => {
                  if (!invalid && draft !== undefined) {
                    void updateSettings({ windowsAgentCpuAffinityMask: mask.trim() })
                    setDraft(undefined)
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.currentTarget.blur()
                  }
                  if (event.key === 'Escape') {
                    event.stopPropagation()
                    setDraft(undefined)
                  }
                }}
              />
            }
          />
        )}
        <div
          data-settings-row=""
          role="status"
          className="flex items-center gap-2 py-3 text-settings-detail text-muted-foreground"
        >
          <Cpu className="size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">
            {host
              ? affinityStatus(t, host, settings)
              : t('settings.windowsCpu.loading', 'Detecting CPU topology…')}
            {override ? (
              <span className="block">
                {t(
                  'settings.windowsCpu.override',
                  'An environment variable overrides this setting.'
                )}
              </span>
            ) : null}
          </span>
        </div>
      </SettingsGroup>
    </SearchableSetting>
  )
}
