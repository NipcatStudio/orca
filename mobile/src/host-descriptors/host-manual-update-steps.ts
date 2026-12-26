import { REMOTE_SERVER_UPDATE_CAPABILITY } from '../../../src/shared/remote-runtime/host-catalog/remote-server-update'
import type { Translate } from '../i18n/mobile-i18n'
import type { HostUpdateSupport } from '../transport/connection/host-status-gates'

function macManualUpdateSteps(reason: string, t: Translate): string | null {
  switch (reason) {
    case 'mac-probing':
      return t(
        'host.edit.updateStepsMacProbing',
        'Checking whether this Mac can install updates automatically. Try again in a moment.'
      )
    case 'mac-keychain':
      return t(
        'host.edit.updateStepsMacKeychain',
        'Unlock the login keychain on this Mac and allow codesign (including apple-tool: partition access via security set-key-partition-list), or update Orca manually on the Mac.'
      )
    case 'mac-recovery':
      return t(
        'host.edit.updateStepsMacRecovery',
        'A previous macOS update on this Mac needs recovery. Recover or reinstall Orca on the Mac (see nipcat-transaction.json) before resuming automatic updates.'
      )
    case 'mac-unsafe-path':
      return t(
        'host.edit.updateStepsMacUnsafePath',
        'Move Orca to a writable APFS location such as /Applications, or update Orca manually on the Mac.'
      )
    case 'mac-signature':
      return t(
        'host.edit.updateStepsMacSignature',
        'This Mac build’s code signature cannot be verified for automatic updates. Reinstall or re-sign Orca on the Mac, or update it manually.'
      )
    case 'mac-release-key':
      return t(
        'host.edit.updateStepsMacReleaseKey',
        'This Mac build does not include a release verification key for automatic updates. Download and install the update manually on the Mac.'
      )
    case 'mac-source':
      return t(
        'host.edit.updateStepsMacSource',
        'Automatic updates on this Mac only apply to interactive Apple Silicon release builds. Update Orca manually on the Mac.'
      )
    default:
      return null
  }
}

// Desktops update through their own app, and servers a client can update need no steps.
export function hostManualUpdateSteps(
  support: HostUpdateSupport | undefined,
  capabilities: readonly string[],
  t: Translate,
  hostPlatform?: NodeJS.Platform
): string | null {
  if (!support) {
    return null
  }
  if (support.automatic && capabilities.includes(REMOTE_SERVER_UPDATE_CAPABILITY)) {
    return null
  }
  const macSteps = macManualUpdateSteps(support.reason, t)
  if (macSteps !== null) {
    return macSteps
  }
  if (support.installMode === 'interactive') {
    return null
  }
  if (support.reason === 'manual-service-update-required') {
    return t(
      'host.edit.updateStepsServiceManager',
      'Update it with its package manager or service manager.'
    )
  }
  if (support.reason === 'unpackaged-build') {
    return t('host.edit.updateStepsSourceCheckout', 'Update it from its source checkout.')
  }
  if (
    hostPlatform === 'linux' &&
    support.installMode === 'unsupported-headless-serve' &&
    support.reason === 'updater-unavailable' &&
    !('manualOnly' in support && support.manualOnly === true)
  ) {
    return t(
      'host.edit.updateStepsServerOld',
      "This server is on an older version that doesn't support cross-machine updates. Update it once on the server itself, then you can update it from here."
    )
  }
  return t('host.edit.updateStepsServer', 'Update Orca on the server, then restart it.')
}
