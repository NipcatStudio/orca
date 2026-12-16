import type { CommandSpec } from '../discovery/command-spec'
import { CLI_GLOBAL_FLAGS as GLOBAL_FLAGS } from '../../shared/cli/cli-argument-boundary'

export const BOT_LANE_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['bot', 'lanes'],
    summary: 'List dedicated bot lanes',
    usage: 'orca bot lanes [--bot <name>]',
    allowedFlags: [...GLOBAL_FLAGS, 'bot']
  },
  ...['create', 'update', 'reset', 'archive'].map((action): CommandSpec => ({
    path: ['bot', 'lane', action],
    summary: `${action} a dedicated bot lane`,
    usage: `orca bot lane ${action} ${action === 'create' ? '--slug <slug> --name <name> --purpose <text> [--keep-chat-agent]' : `<slug>${action === 'update' ? ' [--reset-if-changed]' : ''}`}${action === 'create' || action === 'update' ? ' [--external-sync on|off]' : ''}`,
    allowedFlags: [
      ...GLOBAL_FLAGS,
      'bot',
      ...(action === 'create' || action === 'update' ? ['external-sync'] : []),
      ...(action === 'create' ? ['keep-chat-agent'] : []),
      ...(action === 'update' ? ['reset-if-changed'] : []),
      'slug',
      'name',
      'purpose',
      'charter',
      'charter-file',
      'agent',
      'model',
      'effort',
      'repo',
      'worktree',
      'from-chat',
      'migrate-open-items',
      'handover',
      'no-handover'
    ],
    booleanFlags: [
      'handover',
      'no-handover',
      'migrate-open-items',
      ...(action === 'create' ? ['keep-chat-agent'] : []),
      ...(action === 'update' ? ['reset-if-changed'] : [])
    ],
    ...(action === 'create' ? {} : { positionalArgs: ['slug'] })
  }))
]
