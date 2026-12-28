import type { CommandSpec } from '../discovery/command-spec'
import type { HandlerGroup } from '../dispatch/handler-group-manifest'

export const NIPCAT_SPECS: CommandSpec[] = [
  {
    path: ['nipcat', 'dispatch', 'inspect'],
    summary: 'Inspect an item, its lane placement and linked workers',
    usage: 'orca nipcat dispatch inspect --item <n> [--lane <slug>] [--bot <name>] [--json]',
    allowedFlags: ['item', 'lane', 'bot', 'json', 'help']
  },
  {
    path: ['nipcat', 'dispatch', 'ensure'],
    summary: 'Continue one linked worker or start a worker as the current caller',
    usage:
      'orca nipcat dispatch ensure --item <n> --request-id <id> [--lane <slug>] [--worktree <sel>] [--repo <project>] [--agent <agent>] [--model <model>] [--effort <level>] [--subject <title>] (--body <text> | --body-file <path>) [--expected-version <v>] [--mode auto|continue|new] [--json]',
    allowedFlags: [
      'item',
      'request-id',
      'lane',
      'worktree',
      'repo',
      'agent',
      'model',
      'effort',
      'subject',
      'body',
      'body-file',
      'expected-version',
      'mode',
      'json',
      'help'
    ],
    notes: [
      'The dispatch modes are auto (default), continue and new. Reuse the same request ID and input after a lost reply. Auto refuses ambiguous workers. Use new to force a launch. A repo alone creates a top-level worktree.'
    ]
  },
  {
    path: ['nipcat', 'evidence', 'peek'],
    summary: 'Read bounded evidence from a local Git worktree',
    usage:
      'orca nipcat evidence peek --worktree <path-or-selector> [--rev <ref>] [--status] [--diff <range>] [--file <relpath> --start <n> --end <n>] [--log-file <path> --tail <n>] [--max-bytes <n>] [--json]',
    allowedFlags: [
      'worktree',
      'rev',
      'status',
      'diff',
      'file',
      'start',
      'end',
      'log-file',
      'tail',
      'max-bytes',
      'json',
      'help'
    ],
    booleanFlags: ['status'],
    notes: [
      'Status describes the checkout. --rev resolves a commit and selects its file contents. Logs must be inside the checkout. Use A..B or A...B for a patch. Output is compact JSON (default 12288 bytes, maximum 32768).'
    ]
  }
]

export const NIPCAT_HANDLERS: HandlerGroup = {
  name: 'nipcat',
  keys: NIPCAT_SPECS.map((spec) => spec.path.join(' ')),
  load: async () => (await import('./handlers.js')).handlers
}
