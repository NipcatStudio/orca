import type { HandlerContext } from '../../dispatch/dispatch'
import { getOptionalStringFlag } from '../../arguments/flags'
import { RuntimeClientError } from '../../runtime/connection/types'

export function assertLaneSendFlags(flags: HandlerContext['flags']): void {
  if (flags.has('lane')) {
    if (flags.has('on-client') || flags.has('on')) {
      throw new RuntimeClientError(
        'lane_cross_host_not_supported_yet',
        '--on-client with --lane is not supported yet.'
      )
    }
    if (
      !getOptionalStringFlag(flags, 'to')?.startsWith('bot:') ||
      flags.has('chat') ||
      flags.has('item')
    ) {
      throw new RuntimeClientError(
        'invalid_argument',
        '--lane requires --to bot:<name> and is mutually exclusive with --chat and --item.'
      )
    }
  }
}
