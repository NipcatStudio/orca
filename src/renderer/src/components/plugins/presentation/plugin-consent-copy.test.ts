import { afterEach, expect, it } from 'vitest'
import { setRendererUiLanguage, translate } from '@/i18n/i18n'
import { pluginUpdateAccessGrowth } from '#shared/plugins/approval/plugin-update-access-growth'
import { pluginExecutionProfile } from '#shared/plugins/contributions/plugin-execution-profile'
import { pluginManifestSchema } from '#shared/plugins/manifest/plugin-manifest'
import { updateChanges } from '../review/PluginUpdateCandidate'
import {
  pluginPointsFromManifest,
  pluginTrust
} from '../../../store/plugins/installation/plugin-access-profile'
import { pluginTrustWarnings } from '../../../store/plugins/installation/plugin-consent-copy'

function manifest(commands: boolean, entry = 'mcp/server.mjs') {
  return pluginManifestSchema.parse({
    manifestVersion: 2,
    id: 'sample',
    name: 'Sample',
    version: '1.0.0',
    engines: { orca: '>=1.4.310' },
    execution: 'declarative',
    contributes: {
      commands: commands ? [{ id: 'sample.tasks', title: 'Tasks', action: 'view.tasks' }] : [],
      mcpServers: [{ name: 'sample', entry }]
    }
  })
}

afterEach(() => setRendererUiLanguage('en'))

it.each([
  ['en', 'Its commands can act', 'which can start programs', 'run bundled code'],
  ['zh', '其命令可代表你', '这些服务器可以启动程序', '用你的账户权限运行随包代码']
] as const)(
  'discloses bundled execution alongside any command authority in %s',
  async (locale, command, servers, code) => {
    await setRendererUiLanguage(locale)
    for (const commands of [false, true]) {
      const next = manifest(commands)
      const trust = pluginTrust({
        execution: pluginExecutionProfile(next),
        points: pluginPointsFromManifest(next)
      })
      const expected = [
        ...(commands ? [expect.stringContaining(command)] : []),
        expect.stringContaining(servers),
        expect.stringContaining(code)
      ]
      expect(pluginTrustWarnings(trust)).toEqual(expected)
      const accessGrowth = pluginUpdateAccessGrowth(manifest(commands, 'mcp/old.mjs'), next)
      expect(updateChanges({ manifest: next, accessGrowth }, translate).warnings).toEqual(
        expect.arrayContaining(expected)
      )
    }
  }
)
