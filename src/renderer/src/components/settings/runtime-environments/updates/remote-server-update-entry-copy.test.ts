import { expect, it } from 'vitest'
import type { RemoteServerUpdateSupport } from '../../../../../../shared/remote-runtime/host-catalog/remote-server-update'
import type { RemoteServerUpdateEntry } from '../../../../../../shared/remote-runtime/host-updates/remote-server-update-entry'
import { getRemoteServerManualUpdateHelp } from './RemoteServerUpdateStatus'

const identityT = (_key: string, fallback: string): string => fallback

function makeEntry(reason: RemoteServerUpdateSupport['reason']): RemoteServerUpdateEntry {
  return {
    environmentId: 'mac-env',
    name: 'Mac Host',
    phase: 'manual',
    currentVersion: '1.0.0-nipcat.1',
    targetVersion: '1.0.0-nipcat.2',
    progress: null,
    runtimeId: 'mac-runtime',
    liveTabCount: 0,
    liveLeafCount: 0,
    error: null,
    support: { installMode: 'interactive', automatic: false, reason }
  }
}

it('maps all 7 mac-* remote update reasons to actionable desktop help copy', () => {
  const macReasons: RemoteServerUpdateSupport['reason'][] = [
    'mac-probing',
    'mac-keychain',
    'mac-recovery',
    'mac-unsafe-path',
    'mac-signature',
    'mac-release-key',
    'mac-source'
  ]
  for (const reason of macReasons) {
    const help = getRemoteServerManualUpdateHelp(makeEntry(reason), identityT as never)
    expect(help).not.toBe('Update Orca on the server host.')
    expect(help.length).toBeGreaterThan(20)
  }
  expect(getRemoteServerManualUpdateHelp(makeEntry('mac-keychain'), identityT as never)).toMatch(
    /keychain.*apple-tool:/i
  )
  expect(getRemoteServerManualUpdateHelp(makeEntry('mac-recovery'), identityT as never)).toMatch(
    /nipcat-transaction\.json/i
  )
})
