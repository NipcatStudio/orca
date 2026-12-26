import { expect, it } from 'vitest'
import { hostManualUpdateSteps } from './host-manual-update-steps'

const identityT = (_key: string, fallback: string): string => fallback

it('maps all 7 mac-* remote update reasons on mobile including interactive mode', () => {
  const macReasons = [
    'mac-probing',
    'mac-keychain',
    'mac-recovery',
    'mac-unsafe-path',
    'mac-signature',
    'mac-release-key',
    'mac-source'
  ]
  for (const reason of macReasons) {
    const steps = hostManualUpdateSteps(
      { installMode: 'interactive', automatic: false, reason },
      ['updater.remote-control.v1'],
      identityT as never,
      'darwin'
    )
    expect(steps).not.toBeNull()
    expect(steps!.length).toBeGreaterThan(20)
  }
  expect(
    hostManualUpdateSteps(
      { installMode: 'interactive', automatic: false, reason: 'mac-keychain' },
      [],
      identityT as never,
      'darwin'
    )
  ).toMatch(/keychain.*apple-tool:/i)
  expect(
    hostManualUpdateSteps(
      { installMode: 'interactive', automatic: false, reason: 'mac-recovery' },
      [],
      identityT as never,
      'darwin'
    )
  ).toMatch(/recovery|nipcat-transaction\.json/i)
  expect(
    hostManualUpdateSteps(
      { installMode: 'interactive', automatic: false, reason: 'updater-unavailable' },
      [],
      identityT as never,
      'win32'
    )
  ).toBeNull()
})
