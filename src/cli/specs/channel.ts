import type { CommandSpec } from '../discovery/command-spec'
import { CLI_GLOBAL_FLAGS as GLOBAL_FLAGS } from '../../shared/cli/cli-argument-boundary'

const AS_BOT =
  "Run it from a bot's chat or one of its automation runs; it acts as that bot on the channel you name."
const VERBS =
  'A verb is one the channel answers: `status`, `find`, `read`, `check`, `post`, `attach`, `react`, `edit`, `pin`, `delete`.'
const REF =
  'A ref is the channel’s own: whatever `orca channel <source> find` or your bot’s waking message printed.'
const PROACTIVE_GUARD =
  'A write outside the thread that woke you needs the channel’s own permission: a chat it may write in, and writes not read-only.'

export const CHANNEL_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['channel'],
    summary: 'Read, post, react and manage messages on a locally hosted channel, as this bot',
    usage:
      'orca channel <source> <verb> [--ref <place|message>] [--text <text> | --text-file <path|->] [--emoji <emoji>] [--card-file <path|->] [--limit <n>] [--json]',
    allowedFlags: [
      ...GLOBAL_FLAGS,
      'source',
      'verb',
      'ref',
      'text',
      'text-file',
      'emoji',
      'card-file',
      'card-format',
      'limit',
      'before',
      'remove'
    ],
    positionalArgs: ['source', 'verb'],
    notes: [
      AS_BOT,
      VERBS,
      REF,
      PROACTIVE_GUARD,
      'To answer the thread that woke you, use `orca bot reply` instead.',
      '`orca channel <source> status` with no --ref shows that channel’s connection status.'
    ]
  }
]
