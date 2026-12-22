import { z } from 'zod'
import {
  BOT_TOOL_ENV_NAME_PATTERN,
  BOT_TOOL_NAME_PATTERN,
  BotToolUrl,
  botToolDetail,
  type BotToolServer
} from '../../bot-tools'
import { isSafeDisplayText } from '../../text/display-text-safety'
import { isPluginRepositoryPath } from '../installation/plugin-path-safety'
import { pluginFieldDoc, pluginPathFieldDoc } from '../manifest/plugin-schema-field-docs'

/** First release that reads `contributes.mcpServers`. */
export const PLUGIN_MCP_SERVERS_SINCE = '1.4.276'
export const PLUGIN_MCP_ENTRY_SINCE = '1.4.310'
const SINCE = PLUGIN_MCP_SERVERS_SINCE

export const PLUGIN_MCP_SERVER_LIMIT = 16

const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !value.includes('\0') && !/[\r\n]/.test(value), 'must be one line')

// Why no headers: a manifest is public, so anything secret belongs to the user's own sign-in.
export const pluginMcpServerContributionSchema = z
  .object({
    name: z
      .string()
      .regex(BOT_TOOL_NAME_PATTERN)
      .meta(
        pluginFieldDoc(
          'Server name agents see, unique in this plugin: letters, digits, `-` and `_`, at most 64.',
          SINCE,
          ['datadog']
        )
      ),
    url: BotToolUrl.optional().meta(
      pluginFieldDoc(
        'Streamable HTTP address of a remote server. Give exactly one of `url`, `command` and `entry`.',
        SINCE,
        ['https://mcp.datadoghq.com/mcp']
      )
    ),
    command: text(1024)
      .refine((value) => value !== '' && value.trim() === value, 'enter one executable')
      .optional()
      .meta(pluginFieldDoc('Executable that starts a local (stdio) server.', SINCE, ['npx'])),
    entry: z
      .string()
      .max(1024)
      .regex(/\.(?:mjs|cjs|js)$/)
      .refine(
        (path) =>
          isPluginRepositoryPath(path) &&
          !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(path) &&
          !/^\.git\//i.test(path),
        'use a safe POSIX path inside the plugin'
      )
      .optional()
      .meta(
        pluginPathFieldDoc(
          'JavaScript stdio server run with your account’s permissions by the host runtime. Use a POSIX path ending in .mjs, .cjs or .js.',
          PLUGIN_MCP_ENTRY_SINCE,
          ['mcp/server.mjs']
        )
      ),
    args: z
      .array(text(4096))
      .max(64)
      .optional()
      .meta(
        pluginFieldDoc('Arguments for `command` or `entry`.', SINCE, [['-y', '@acme/mcp-server']])
      ),
    env: z
      .record(z.string().regex(BOT_TOOL_ENV_NAME_PATTERN), text(4096))
      .optional()
      .meta(pluginFieldDoc('Public environment variables for `command` or `entry`.', SINCE))
  })
  .strict()
  .superRefine((server, ctx) => {
    if (
      [server.url, server.command, server.entry].filter((value) => value !== undefined).length !== 1
    ) {
      ctx.addIssue({ code: 'custom', message: 'give exactly one of url, command or entry' })
    } else if (
      server.entry &&
      Object.keys(server.env ?? {}).some((key) => /^(?:NODE_|ELECTRON_|BUN_|DYLD_|LD_)/i.test(key))
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['env'],
        message: 'Bundled servers cannot override runtime environment variables'
      })
    } else if (
      server.entry &&
      [...(server.args ?? []), ...Object.values(server.env ?? {})].some(
        (value) => !isSafeDisplayText(value)
      )
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Bundled server arguments and environment values must be safe single-line text'
      })
    } else if (server.url !== undefined && (server.args || server.env)) {
      ctx.addIssue({ code: 'custom', message: 'args and env are only for command or entry' })
    }
  })
  .meta({
    id: 'McpServerContribution',
    description: 'An MCP server Orca offers to the agents it launches, beside the user’s own.'
  })

export type PluginMcpServerContribution = z.infer<typeof pluginMcpServerContributionSchema>

/** The server as Orca's tools file holds it; the contribution's rules are the file's, or stricter. */
export function pluginMcpServerTool(contribution: PluginMcpServerContribution): BotToolServer {
  const { name, url, command, args, env } = contribution
  if (url !== undefined) {
    return { name, url }
  }
  if (!command) {
    throw new Error('Bundled MCP entries require a verified plugin root')
  }
  return { name, command, args: args ?? [], ...(env ? { env } : {}) }
}

/** Its name with its URL or the command line that starts it, as reviews and lists show it. */
export const pluginMcpServerListing = (
  contribution: PluginMcpServerContribution
): { name: string; detail: string } => ({
  name: contribution.name,
  detail: contribution.entry
    ? [
        'Bundled JavaScript',
        JSON.stringify(contribution.entry),
        JSON.stringify(contribution.args ?? []),
        JSON.stringify(contribution.env ?? {})
      ].join(' ')
    : botToolDetail(pluginMcpServerTool(contribution))
})
