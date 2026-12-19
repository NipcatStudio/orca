# Discord Connector

A trusted worker for Orca hosts with the local channel API (1.4.309 or later). Its source is `discord-bot`, separate from the cloud connector. It uses Discord’s Gateway, not a public HTTP endpoint.

## Build and review

Use Node 24.12 or newer. From this directory:

```sh
npm ci --workspaces=false --no-fund --no-audit
npm run typecheck
npm test
node scripts/stage-orca-plugin.mjs
```

The last step bundles the worker, rejects symlinks, unexpected files and non-builtin external dependencies, and activates the staged module with an offline host double. It does not sign in or modify an Orca installation. From the repository root:

```sh
pnpm validate:plugin resources/connectors/orca-discord-connector
orca plugin dev load ./resources/connectors/orca-discord-connector
```

For a persistent installation use `orca plugin install ./resources/connectors/orca-discord-connector` **instead** of dev load. Review the capabilities and approval fingerprint before granting access. Release builds ship the directory as a resource, not an enabled plugin. Rebuild after changes and review the new fingerprint. Use Orca’s plugin manager to disable or uninstall.

## Configure a Bot

1. Use a dedicated Discord bot and a private Forum accessible only to the intended owners. **All open Items for the selected Orca Bot, including their comments, can appear there.** Limit which other channels the bot can view. Enable Message Content Intent in the Discord developer portal.
2. Allow View Channel, Read Message History, Send Messages, Send Messages in Threads, Manage Threads, Embed Links, Attach Files and Add Reactions. Create the tags `planned`, `in_progress`, `needs_you`, `waiting`, `done`, `canceled` or allow Manage Channels so the connector can add them. Leave room for all six tags.
3. In the plugin’s **Discord settings** panel, select an existing Orca Bot. Provide Guild ID, Forum Channel ID, owner User IDs, and optionally an active default Lane ID or slug. Enter the Bot Token only in the password field; the panel uses Orca’s encrypted secrets store. Each connection uses one Discord token. Leave proactive writes off unless needed. Save, then check the status and sync.
4. Send an owner DM, create a forum post, or mention the bot in the configured guild. Start a message with `[lane]` or `#lane` to override the default. Existing Item threads always route back to that Item, without a mention. In an owner-created thread the bot maintains its own summary instead of editing the owner’s message. Use the decision buttons or submit the form in the thread.

Watched notifications apply only to new posts directly in the selected text or announcement channels. Each watched channel can optionally target a specific active owner Lane (`watchedChannelLanes`); channels without an override inherit the default inbound Lane, and an archived or deleted target Lane falls back safely to the default inbound Lane (or Bot home chat). The optional bot and webhook setting covers both sources and excludes this bot. Watching starts at the latest post and resumes from the saved cursor after a disconnect. Threads still require an owner mention or an existing owner conversation, and threads under a watched channel inherit that channel’s target Lane on new conversations.

## Additional forums

Under **Additional Bot forums**, select one Orca Bot and one private forum per row on the same server. Each Bot and forum can appear only once. The primary Bot keeps its original forum, DMs, text mentions, watched channels and default Lane. Additional forums share the Discord connection, owner list and card style. Choose an active owner Lane per row or leave new posts in that Bot’s home chat. For a Bot without a Discord channel entry, save the mapping once to load its Lanes. An explicit Lane prefix overrides the default on new posts. Replies stay with the original Item.

New Item comments mirror images and documents through Orca’s attachment store. The connector replaces local attachment references with filenames, uploads up to ten files per message (8 MiB each) and posts additional batches in the same thread. If a file is missing, oversized or rejected, the comment still posts with a short notice. Previously synced comments are not replayed.

**Save settings** stores the optional `forumBindings` array on the primary Bot. For each new Bot the plugin registers a channel entry without a token so Orca can authorize its Items. Removing a row stops its sync and leaves its local history intact. **Sync Items** reconciles eligible Items across all active forums on this connection.

**Outbound Item sync** follows Orca’s external sync setting for each Lane on host API 1.13 and later. Check additional Lanes for Discord per Bot and save settings. **No lane** applies only to Items without a Lane ID. A Home Lane has its own ID and setting. Existing threads keep syncing until explicitly turned off. Items created from a Discord forum start with **On**.

**Individual Item sync** writes directly to Orca on host API 1.13 and later. **On** syncs the Item now. **Off** deletes the linked Discord post and its replies. If deletion fails, updates stop and the connector retries on Item changes and every five minutes. Turning sync back on after deletion creates a new post and replays the Item’s comment history. **Inherit** clears the manual setting and resumes existing threads, or uses Lane and plugin defaults for Items without a thread.

Older hosts store individual choices in the plugin. After an upgrade, an explicit Orca choice takes precedence. An inherited Item keeps its old plugin choice until you select a mode in this panel, which clears that local choice. Orca’s native controls show the core setting. The panel also accounts for these local choices, existing threads and plugin defaults.

## Bot-session actions

The worker accepts the verbs below. The host CLI checks a fixed list **before** dispatch. Use its shared spellings after `orca channel discord-bot`; literal `send`, `reply`, `threads`, `topic-update`, `topic-archive` and `doctor` are not host CLI verbs. `REF` is a known `discord:msg:<id>` returned by `find` or `read`.

| Worker action | Host CLI arguments                                                                          |
| ------------- | ------------------------------------------------------------------------------------------- |
| status        | `status`                                                                                    |
| doctor        | `check --ref discord-bot:forum`                                                             |
| threads       | `find --ref discord-bot:forum`                                                              |
| read          | `read --ref REF --limit 20` (older messages: `--before ID`; snapshots: `--text offset=100`) |
| send          | `post --ref REF --text TEXT`                                                                |
| reply         | `post --ref REF/reply --text TEXT`                                                          |
| react         | `react --ref REF --emoji 👀` (optionally `--remove`)                                        |
| attach        | `attach --ref REF --text STORE_PATH` (Orca attachment store only)                           |
| topic-update  | `edit --ref REF --text TEXT` (bot-owned message)                                            |
| topic-archive | `edit --ref REF --text archive` (bound Item thread)                                         |

Use `orca bot reply` for the waking request. Proactive writes require an owner turn, enabled writes, and an unmuted target in the current conversation when one is active. Forwarded media beyond the inline limit has a `discord:msg:<parent>/<child>/<file>` locator for `read --ref`. Replies over four parts become Markdown files.

Item comments paginate at paragraph and sentence boundaries. Long code blocks reopen with their original language, and an indivisible link or inline span too large for a message goes in a Markdown attachment. Outside code, tables become lists and local file links keep their labels. Web links use angle brackets to avoid link previews while preserving uploaded image previews.

Inbound Discord voice messages and audio files (Ogg Opus or Vorbis, .opus, MP3, M4A, WAV and audio WebM) can be up to 25 MiB each. The connector checks the file type and container signature, then supplies an Orca attachment reference to the Bot. Audio playback or transcription depends on the receiving agent. Other files retain the 8 MiB limit.

The worker keeps a separate WAL database per Bot, server and forum and a content-addressed media cache under `~/.orca/discord-bot/<profile>/<account>/`. Treat those files as private. Forget the token in the panel before removal, then stop the worker before deleting local data. Deleting `state.db` loses topic mapping and deduplication, so reconnecting can create duplicate topics. Removing local data does not delete messages or attachments in Discord or Orca.
