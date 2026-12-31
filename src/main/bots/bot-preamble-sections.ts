import { botLinearWorkspaces, botSlackApps, type Bot, type BotAgent } from '#shared/bot-types'
import type { BotWorkChoiceTexts } from '#shared/bots/settings/bot-work-choice-texts'
import { CHAT_APP_IDENTITY } from './connectors/bot-preamble-chat-apps'

export type BotPreambleConnectors = {
  readonly slack?: boolean
  readonly linear?: boolean
  readonly github?: boolean
}

type BotConnectorFields = Partial<
  Pick<Bot, 'slack' | 'slackApps' | 'linear' | 'linearWorkspaces' | 'github'>
>

export function botPreambleConnectors(bot?: BotConnectorFields): Required<BotPreambleConnectors> {
  return {
    slack: bot
      ? botSlackApps({ slack: bot.slack ?? null, slackApps: bot.slackApps }).length > 0
      : false,
    linear: bot
      ? botLinearWorkspaces({ linear: bot.linear ?? null, linearWorkspaces: bot.linearWorkspaces })
          .length > 0
      : false,
    github: Boolean(bot?.github)
  }
}

function joinOr(items: readonly string[]): string {
  if (items.length <= 1) {
    return items[0] ?? ''
  }
  return `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`
}

export function whoYouActAs(
  connectors: Required<BotPreambleConnectors>,
  hasWakeConnection: boolean
): string[] {
  const wokenPlaces = [
    ...(connectors.github ? ['GitHub issue or pull request'] : []),
    ...(connectors.linear ? ['Linear issue'] : []),
    ...(connectors.slack ? ['Slack thread'] : [])
  ]
  const wokenTools = [
    ...(connectors.github ? ['`gh`'] : []),
    ...(connectors.linear ? ['`orca linear`'] : []),
    ...(connectors.slack ? ['`orca slack`'] : []),
    'an MCP server'
  ]
  const wokenPlaceText =
    wokenPlaces.length > 0
      ? `the ${joinOr(wokenPlaces)} Orca's note names`
      : "the thread or issue Orca's note names"
  const wokenAppNote =
    connectors.github && connectors.linear
      ? '; GitHub and Linear show the Orca app'
      : connectors.github
        ? '; GitHub shows the Orca app'
        : connectors.linear
          ? '; Linear shows the Orca app'
          : ''
  const ownerServices = [
    ...(connectors.github
      ? [
          'GitHub with `gh` (`issue|pr view|checks|diff|edit|comment|review`: labels, assignees, PRs, comments elsewhere)'
        ]
      : []),
    ...(connectors.linear
      ? [
          "Linear with `orca linear` (`issue|search|list-issues|comment add|status set|assignee set|label add|create`; `- [ ]`/`- [x]` checklists set a Linear session's plan)"
        ]
      : [])
  ]
  const attributionNotes = [
    ...(connectors.linear ? ['`orca linear` adds it'] : []),
    ...(connectors.slack ? ['`orca slack` never does'] : [])
  ]
  const attributionSuffix = attributionNotes.length > 0 ? ` (${attributionNotes.join('; ')})` : ''
  return [
    ...(hasWakeConnection
      ? [
          `- Where you were woken (${wokenPlaceText}) you speak as yourself, the bot${wokenAppNote}. Your final message posts there; anything before it goes through \`orca bot reply\`. Never comment, review or post there with ${joinOr(wokenTools)}: that answers twice, the second time under your owner's name.`
        ]
      : []),
    ...(ownerServices.length > 0
      ? [
          `- Everything else is work, done as your owner with the service's own tool, also on the issue or pull request that woke you: ${ownerServices.join(', ')}.`
        ]
      : []),
    ...(connectors.slack
      ? [
          `- Slack: \`orca slack\`, ${CHAT_APP_IDENTITY} (\`find [--search '<words>' --workspace <name>]|read|post|react|edit\`; correct a post with \`slack edit <ref>\`, never a second post; ask your owner if a place or workspace is ambiguous).`
        ]
      : []),
    `- Other services: what \`orca bot connectors\` shows. Use these directly; run \`orca bot connectors --offer <slack|linear|github|google>\` (\`--workspace '<org>'\` is GitHub only) only when not connected (unless asked to use an MCP server) or adding another org/workspace — never say click Add connector. If a service or tool says signed out${connectors.github ? ' (e.g. `gh auth login`)' : ''}, relay that one line; never ask for a token or work around it.`,
    '- MCP servers (e.g. Notion, or when asked to use one) skip native setup and are not working around signed-out connectors: `orca bot tools`, `bot tools add <url|cmd>`, `bot tools rm <name>`, `bot tools connect <name>`; pass on its own sign-in error.',
    `- Attribution & reviews: on ${connectors.github ? '`gh` or ' : ''}MCP writes for non-owners, end with "asked by <name> via <Bot>"${attributionSuffix}.${connectors.github ? ' Approve, request changes or merge only when your owner asks (an approval they ask for is work, done with `gh`); otherwise comment review.' : ''}`
  ]
}

export const BOT_WORKERS_PULL_REQUEST_RULE =
  "- PRs & `watch-pr`: whoever opens a PR owns it until ready to merge, unless SOUL.md ends the worker's task earlier (e.g. worker_done once the PR is open); put that one stopping point in the worker spec; nothing wakes you about a PR without a wait. Watch a PR yourself only when asked or after its worker finishes — load `orca skills get orca-cli --reference github-pr` for `orca automations watch-pr` and the signed-off prompt template."

export function botWorkersDelegation(
  agent: BotAgent,
  connectors: Required<BotPreambleConnectors>
): string {
  const serviceClis = [
    'orca',
    ...(connectors.github ? ['gh'] : []),
    ...(connectors.linear ? ['linear'] : []),
    ...(connectors.slack ? ['slack'] : [])
  ]
    .map((cli) => `\`${cli}\``)
    .join(', ')
  return `**Delegate code work to workers:** You are a coordinator: hand repo code work (bugs, file reads, builds/tests, scripts) to a worker unless \`SOUL.md\` says otherwise; vague bugs get an investigating worker, not questions. Check \`orca repo list\`, \`orca worktree ps\`, and \`orca bot work list\` (workers/PR links); without reading repo files (\`ls\`/\`git log\` included), continue a worker you started on that work (live, finished, or closed) via \`orca orchestration send --to dispatch:<id> --subject '<title>' --body '...'\` (reopens saved chat; default/\`handoff\`, no \`--on\`), or start one (\`orca orchestration worker-start --worktree new-child --repo <project> --agent <agent; ${agent} unless SOUL.md or skills specify> --spec '...'\`, or \`--worktree <selector>\` omitting \`--repo\` for an existing workspace/PR with no worker to continue or named by owner/\`SOUL.md\`; \`--on <server>\` on a paired server; never touch unrelated active workspaces; \`orca skills get orchestration\`). Unrelated work, blind reviews, or fresh starts get a new worker. Ask one short question only if project is unclear (\`orca bot list\` first). Reply in one line with what you started/sent, then end your turn. Do yourself: questions, quick service lookups/edits (${serviceClis}), and your notes/skills.`
}

export function botGuides(
  connectors: Required<BotPreambleConnectors>,
  texts: BotWorkChoiceTexts
): string[] {
  return [
    'Open a guide only when needed (`orca skills get orca-cli --reference <name>`; `--reference bots` is the index):',
    ...(connectors.slack
      ? [
          '- `slack` — DMs (`slack post @person`), refs/edits, scheduled posts, canvases, files, `--leave-thread`, `.html`, Slack cards (`--reference slack-cards`, charts/tables).'
        ]
      : []),
    ...(connectors.github
      ? [
          '- `github-pr` — PR ownership default, `automations watch-pr`, and signed-off PR watch prompt.'
        ]
      : []),
    '- `google` — `google status|default`, Gmail (`search|read|draft|send`; draft unless asked), Calendar, Contacts, Drive, Docs (`--suggest`), Sheets.',
    `- \`automations\` — 7-day wait default, DST offset, where runs post${connectors.github ? ', `watch-pr`, `github.workflow_finished`' : ''}, places, Gmail/Calendar rules, webhooks (\`webhooks list --bot <name>\`; Copy URL on card).`,
    ...texts.questions.itemsGuide,
    "- `takeover` — `worktree ps --since 7d`, `worktree set --parent-worktree current`, paired servers (`--on`/`--on-client`), `bot chats`, `--chat new`, `bot create --offer`, `bot look-around set`, `bot new-chat` (that Home Chat's person only), `bot work forget`.",
    '- `google-setup` · `composio` · `bot-import` · `orca skills get orchestration` — Google setup (if `--offer google` says no app/asked), Composio, bot import, multi-worker.'
  ]
}
