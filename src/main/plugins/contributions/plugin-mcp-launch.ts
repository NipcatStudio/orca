import { realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { BotToolServerSchema, type BotToolServer } from '../../../shared/bot-tools'
import {
  devPluginConsentIdentity,
  fingerprintPluginConsent
} from '../../../shared/plugins/approval/plugin-consent-fingerprint'
import { pluginMcpServerTool } from '../../../shared/plugins/contributions/plugin-mcp-server-contribution'
import {
  isBunAotExecutable,
  isBunCompiledExecutable
} from '../../../shared/runtime/bun-compiled-executable'
import { buildOrcaInternalChildArgs } from '../../../shared/runtime/orcad-internal-child'
import { botToolsPath } from '../../bots/bot-tools-path'
import { resolveContainedPluginArtifact } from '../artifacts/plugin-contained-artifact'
import { verifyDeclarativePluginContent } from '../artifacts/plugin-declarative-content-integrity'
import type { ValidDiscoveredPlugin } from '../discovery/plugin-discovery'
import { assertCurrentMcpRoot, BUNDLED_MCP_FLAG } from './plugin-mcp-root'

export async function resolvePluginMcpServers(
  plugin: ValidDiscoveredPlugin,
  hostEntryPath: string | undefined,
  folder: string
): Promise<BotToolServer[]> {
  const servers = plugin.manifest.contributes.mcpServers
  if (!servers.some((server) => server.entry)) {
    return servers.map(pluginMcpServerTool)
  }
  const root = await realpath(plugin.rootDir)
  const hash = plugin.consentContentHash
  const mode = plugin.isDev ? 'dev' : 'installed'
  if (!hash || (!plugin.isDev && hash !== plugin.contentHash)) {
    throw new Error('Missing approved MCP package identity')
  }
  if (
    !plugin.isDev &&
    root !== join(await realpath(dirname(dirname(plugin.rootDir))), plugin.pluginKey, hash)
  ) {
    throw new Error('Bundled MCP install directory changed')
  }
  const identity = plugin.isDev ? devPluginConsentIdentity(root, hash) : hash
  if (fingerprintPluginConsent(plugin.manifest, identity) !== plugin.consentFingerprint) {
    throw new Error('Bundled MCP approval changed')
  }
  await verifyDeclarativePluginContent(plugin)
  await assertCurrentMcpRoot(root, plugin.pluginKey, hash, mode)
  const aot = isBunAotExecutable()
  if (!aot && (!hostEntryPath || !isAbsolute(hostEntryPath))) {
    throw new Error('Missing plugin host executable entry')
  }
  const runtime = aot ? buildOrcaInternalChildArgs('plugin-host-entry') : [hostEntryPath!]
  const env = aot
    ? {}
    : isBunCompiledExecutable()
      ? { BUN_BE_BUN: '1' }
      : { ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' }
  return Promise.all(
    servers.map(async (server) => {
      if (!server.entry) {
        return pluginMcpServerTool(server)
      }
      const entry = await resolveContainedPluginArtifact(root, server.entry)
      if (entry !== join(root, server.entry)) {
        throw new Error('Bundled MCP entry must match its real path')
      }
      return BotToolServerSchema.parse({
        name: server.name,
        command: process.execPath,
        args: [
          ...runtime,
          BUNDLED_MCP_FLAG,
          botToolsPath(folder),
          plugin.pluginKey,
          server.name,
          root,
          hash,
          mode,
          server.entry,
          plugin.consentFingerprint
        ],
        env
      })
    })
  )
}
