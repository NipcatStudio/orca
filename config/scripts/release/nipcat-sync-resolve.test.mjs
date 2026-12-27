import { describe, expect, it } from 'vitest'
import { resolveMechanicalSeamContent, tryAutoResolveCherryPick } from './nipcat-sync-resolve.mjs'

describe('nipcat-sync-resolve mechanical seams', () => {
  it('resolves bots-global-settings.ts uniquely and rejects duplicate mount or deleted anchor', () => {
    const upstream = [
      'export type BotsGlobalSettings = {',
      "  botFollowUps?: 'steer' | 'queue'",
      '  avatarGenerationAgent?: string',
      '}'
    ].join('\n')

    const ok = resolveMechanicalSeamContent('src/shared/bots-global-settings.ts', upstream)
    expect(ok.ok).toBe(true)
    expect(ok.content).toContain('nipcatBotFocusEnabled?: boolean')

    // Reject duplicate mount (idempotency guard).
    const dup = resolveMechanicalSeamContent('src/shared/bots-global-settings.ts', ok.content)
    expect(dup.ok).toBe(false)
    expect(dup.reason).toBe('already-mounted-or-duplicate')

    // Reject missing/renamed anchor.
    const renamed = upstream.replace('botFollowUps', 'botMessageQueueMode')
    const missing = resolveMechanicalSeamContent('src/shared/bots-global-settings.ts', renamed)
    expect(missing.ok).toBe(false)
    expect(missing.reason).toContain('expected unique anchor')
  })

  it('resolves runtime-store-contract.ts uniquely', () => {
    const upstream = [
      'type StoreSlice = {',
      "    botFollowUps?: GlobalSettings['botFollowUps']",
      "    nativeChatIdleStopMinutes?: GlobalSettings['nativeChatIdleStopMinutes']",
      '}'
    ].join('\n')
    const ok = resolveMechanicalSeamContent(
      'src/main/runtime/construction/runtime-store-contract.ts',
      upstream
    )
    expect(ok.ok).toBe(true)
    expect(ok.content).toContain("nipcatBotFocusEnabled?: GlobalSettings['nipcatBotFocusEnabled']")
  })

  it('resolves BotsSettingsPane.tsx uniquely and rejects missing anchor', () => {
    const upstream = [
      "import { BotAccountGroup, BotComputerGroup } from './BotSettingsGroups'",
      'export function BotsSettingsPane() {',
      '  return (',
      '    <>',
      '      {enabled ? (',
      '        <SettingsSwitchRow',
      '          onChange={() =>',
      "            updateSettings({ botFollowUps: botQueueFollowUps(settings) ? 'steer' : 'queue' })",
      '          }',
      '        />',
      '      ) : null}',
      '    </>',
      '  )',
      '}'
    ].join('\n')
    const ok = resolveMechanicalSeamContent(
      'src/renderer/src/components/settings/bots/BotsSettingsPane.tsx',
      upstream
    )
    expect(ok.ok).toBe(true)
    expect(ok.content).toContain("import { NipcatBotFocusRow } from './NipcatBotFocusRow'")
    expect(ok.content).toContain(
      '<NipcatBotFocusRow settings={settings} updateSettings={updateSettings} />'
    )

    const missing = resolveMechanicalSeamContent(
      'src/renderer/src/components/settings/bots/BotsSettingsPane.tsx',
      upstream.replace('BotComputerGroup', 'BotMachineGroup')
    )
    expect(missing.ok).toBe(false)
  })

  it('rejects any non-allowlisted file immediately without writing', () => {
    const res = tryAutoResolveCherryPick(() => {
      throw new Error('should not inspect unallowlisted file')
    }, ['src/main/bots/bot-turn-context.ts'])
    expect(res).toEqual({
      resolved: false,
      reason: 'unallowlisted:src/main/bots/bot-turn-context.ts',
      files: []
    })
  })
})
