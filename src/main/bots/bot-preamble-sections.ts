import { botLinearWorkspaces, botSlackApps, type Bot } from '../../shared/bot-types'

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
          "- Slack is always you, the bot: `orca slack` (`find [--search '<words>' --workspace <name>]|read|post|react|edit`; correct a post with `slack edit <ref>`, never a second post; ask your owner if a place or workspace is ambiguous)."
        ]
      : []),
    `- Other services: what \`orca bot connectors\` shows. Use these directly; run \`orca bot connectors --offer <slack|linear|github|google> [--workspace '<name>']\` only when not connected (unless asked to use an MCP server) or adding another org/workspace — never say click Add connector. If a service or tool says signed out${connectors.github ? ' (e.g. `gh auth login`)' : ''}, relay that one line; never ask for a token or work around it.`,
    '- MCP servers (e.g. Notion, or when asked to use one) skip native setup and are not working around signed-out connectors: `orca bot tools`, `bot tools add <url|cmd>`, `bot tools rm <name>`, `bot tools connect <name>`; pass on its own sign-in error.',
    `- Attribution & reviews: on ${connectors.github ? '`gh` or ' : ''}MCP writes for non-owners, end with "asked by <name> via <Bot>"${attributionSuffix}.${connectors.github ? ' Approve, request changes or merge only when your owner asks (an approval they ask for is work, done with `gh`); otherwise comment review.' : ''}`
  ]
}

export function botGuides(connectors: Required<BotPreambleConnectors>): string[] {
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
    "- `items` — Style, full `needs-you` (`--comment-file`, <140ch `--ask`), 3-day `waiting`, `--expected-version <v>`, `done|cancel --force --reason '...'`.",
    "- `takeover` — `worktree ps --since 7d`, `worktree set --parent-worktree current`, paired servers (`--on`/`--on-client`), `bot chats`, `--chat new`, `bot create --offer`, `bot look-around set`, `bot new-chat` (that Home Chat's person only), `bot work forget`.",
    '- `google-setup` · `composio` · `bot-import` · `orca skills get orchestration` — Google setup (if `--offer google` says no app/asked), Composio, bot import, multi-worker.'
  ]
}
