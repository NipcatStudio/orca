import { getPresentStringFlag } from '../arguments/flags'
import type { HandlerContext } from '../dispatch/dispatch'
import { RuntimeClientError } from '../runtime/connection/types'

export function externalSyncFlag(flags: HandlerContext['flags'], target: 'lane' | 'item') {
  const value = getPresentStringFlag(flags, 'external-sync')
  if (value === undefined) {
    return {}
  }
  if (value === 'on' || value === 'off' || (value === 'inherit' && target === 'item')) {
    return target === 'lane' ? { externalSyncDefault: value === 'on' } : { externalSync: value }
  }
  throw new RuntimeClientError(
    'invalid_argument',
    target === 'lane'
      ? '--external-sync takes on or off.'
      : '--external-sync takes inherit, on or off.'
  )
}
