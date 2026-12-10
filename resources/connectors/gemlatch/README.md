# GemLatch connector

GemLatch v0.6.1 turns Gemini Web into a local coding agent (mode 1) and a subagent that takes whole
tasks (mode 2). This connector exposes both modes as MCP tools an Orca agent calls directly, so an
agent can check the gateway, hand a task to Gemini Web, follow it, and read the doctor report without
a human retyping CLI commands.

Everything here is plain Node ESM with no dependencies, so the same files run from a checkout and
from a packaged Orca app:

- macOS: `/Applications/Orca.app/Contents/Resources/connectors/gemlatch/`
- Windows: `%LOCALAPPDATA%\Programs\Orca\resources\connectors\gemlatch\`

## Tools

| Tool                            | Wraps                                       | What it does                                                                                                                            |
| ------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `gemlatch_gateway_status`       | gateway `GET /health`                       | Gateway reachability, version, tool count, delegate/shell/read-image flags, workspace root, filesystem mode, key-file presence and mode |
| `gemlatch_gateway_registration` | none                                        | The two registrations that wire GemLatch up: Gemini Web Developer Mode (mode 1) and Orca's MCP settings (mode 2)                        |
| `gemlatch_delegate`             | `gemlatch delegate [OPTIONS]`               | Submits one task to Gemini Web and blocks for the result, reporting the exit code and what it means                                     |
| `gemlatch_wait`                 | `gemlatch wait <TASK_ID> [--timeout N]`     | Waits for a task the gateway still holds and returns its compact report                                                                 |
| `gemlatch_task_status`          | `gemlatch task status [TASK_ID] [--port N]` | Task status, MCP heartbeat, `chat_url` and report path                                                                                  |
| `gemlatch_doctor`               | `gemlatch doctor --format json`             | Gateway, tunnel, Chrome CDP and Gemini Web readiness as structured checks                                                               |

`gemlatch_delegate` arguments follow `gemlatch delegate --help` of v0.6.1 exactly: `prompt` or
`taskFile` (never both), `mention`, `template` (`recon`, `build`, `test`, `review`), `acceptance`
(repeatable, `preset:<name>` works), `acceptanceNote` (repeatable), `constraint` (repeatable),
`timeoutSec`, `continueChat`, `workspace`, `port`. `--new-chat` is the default, as it is upstream.

## Configuration

Resolution order: JSON config file, then environment, then loopback defaults.

Config file, first one that exists:

1. `$ORCA_GEMLATCH_CONFIG`
2. `~/.orca/gemlatch-connector.json`

```json
{
  "cli": "/opt/gemlatch/gemlatch",
  "gatewayUrl": "http://127.0.0.1:3006",
  "cdpPort": 9222,
  "keyFile": "/opt/gemlatch/.runtime/secret.key",
  "mention": "GemLatch",
  "workspace": "/path/to/the/project/to/delegate",
  "cliTimeoutMs": 900000
}
```

Environment overrides: `ORCA_GEMLATCH_CLI`, `ORCA_GEMLATCH_GATEWAY_URL`, `ORCA_GEMLATCH_PORT`,
`ORCA_GEMLATCH_CDP_PORT`, `ORCA_GEMLATCH_KEY_FILE`, `ORCA_GEMLATCH_MENTION`,
`ORCA_GEMLATCH_WORKSPACE`, `ORCA_GEMLATCH_CLI_TIMEOUT_MS`.

No gateway address is compiled in beyond the loopback default `http://127.0.0.1:3006`: point
`gatewayUrl` at whatever host and port your gateway uses. Without `keyFile`, the connector looks for
`secret.key` and `.runtime/secret.key` beside an absolute `cli` path.

## The key never enters the repo, a log or a tool result

- No tool returns the gateway key. `gemlatch_gateway_status` reports the key file's path, whether it
  exists and its permission bits; `gemlatch_gateway_registration` masks the endpoint as
  `http://127.0.0.1:3006/mcp/***`.
- A human who needs the real URL runs `node <this dir>/mcp-server.mjs --print-gateway-url` in a
  terminal. It prints one line and never touches an agent.
- Everything a child process prints is redacted before it reaches a tool result: the key and any
  `/mcp/<key>` path become `***`.
- The Orca registration for mode 2 is secret-free (a command server that reads the key file at run
  time), so it is safe to commit in a project MCP file.

## Mode 1 — Gemini Web calls local sandbox tools

GemLatch's gateway already serves the MCP endpoint at `http://127.0.0.1:3006/mcp/<43-char key>`
(Streamable HTTP; key in `.runtime/secret.key`, mode 0600). No new code is needed, only registration:

1. `gemlatch_gateway_status` to confirm the gateway answers and how many tools it exposes.
2. `gemlatch_gateway_registration` with `target: "gemini-devmode"` for the endpoint (masked), the
   key-file path and the exact steps.
3. Print the real URL with `--print-gateway-url` and paste it into gemini.google.com →
   Preferences → `</> Developer Mode` → Custom MCP App, transport **Streamable HTTP**.
4. Mention `@<AppName>` in the first message of every new Gemini Web chat, or the tools never load.

Gemini Web's Developer Mode wants a public HTTPS endpoint; a tunnel in front of the loopback port is
your side of the setup and this connector never opens one.

## Mode 2 — an agent dispatches work to Gemini Web

Add the connector as an Orca MCP server, from `gemlatch_gateway_registration` with
`target: "orca"`:

```json
{
  "mcpServers": {
    "gemlatch": {
      "type": "stdio",
      "command": "node",
      "args": ["/Applications/Orca.app/Contents/Resources/connectors/gemlatch/mcp-server.mjs"]
    }
  }
}
```

Same thing through Orca's own settings: **Settings → MCP servers → Add a server → Custom server**,
transport `command`, command `node`, argument the `mcp-server.mjs` path above.

Then let the agent call `gemlatch_delegate`; long runs can be followed with `gemlatch_wait`.

## Verified behaviour (measured on GemLatch v0.6.1, not inferred)

- **Read-only tools are auto-approved.** `workspace_snapshot`, `code_outline`, `code_search`,
  `batch_read`, `git_diff` and `get_pending_task` pass through Gemini Web with **zero cards**.
- **`report_task_done` always raises Gemini Web's native Allow/Deny card.** `gemlatch delegate` exits
  **4 `needs_human`** right there. Answering that card is a human's job: this connector never clicks
  it, scripts it, or otherwise goes around it, and a run that hits it stays blocked until a person
  clicks Allow or Deny.
- **Gemini Web may ignore the nonce protocol.** When a turn ends without `report_task_done`, delegation
  exits **7 `completed_unreported`**. The work exists; the receipt does not. Read the last Gemini Web
  turn by hand, then re-dispatch or accept it.
- **`--new-chat` is not always a new chat.** While the previous Gemini Web turn is still generating,
  the new task lands in the same `chat_url`. Compare `chat_url` (or the report) before assuming a
  clean chat, and pass `continueChat` when appending to the same chat is what you want anyway.
- **Rate limiting exits 15 with `retry_after_sec`.** Wait that long; retrying immediately keeps the
  limit in place.

The exit codes the connector reports, as GemLatch defines them: `0` completed, `1` local_error,
`2` failed, `3` needs_input, `4` needs_human, `5` timed_out, `6` cancelled, `7` completed_unreported,
`10` gateway_unreachable, `11` workspace_conflict, `12` cdp_unavailable, `13` gate_mismatch,
`14` review_rejected, `15` rate_limited.

## Files

- `mcp-server.mjs` — MCP stdio server (newline-delimited JSON-RPC 2.0) and the operator flags
- `config.mjs` — config file, environment and loopback defaults
- `gemlatch-cli.mjs` — argv builders per subcommand, child process runner, output caps
- `exit-codes.mjs` — exit code meanings and the human-only card
- `gateway.mjs` — `/health` probe and the two registrations
- `secrets.mjs` — key-file reading, masking, redaction
