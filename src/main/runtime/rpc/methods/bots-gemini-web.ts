import type { GeminiWebConnectorStatus } from '#shared/connectors/gemini-web-connector-types'
import { GEMINI_WEB_MCP_TOOLS } from '../../../gemini-web-connector/gemini-web-mcp-tools'
import { defineMethod, InvalidArgumentError, notShared, type RpcContext } from '../core'
import { ownerOnly } from './bots/access/caller-gates'

function buildStatus(context: RpcContext): GeminiWebConnectorStatus {
  const connector = context.runtime.getGeminiWebConnector()
  if (connector) {
    return connector.getStatus()
  }
  return {
    running: false,
    disabled: process.env.ORCA_GEMINI_WEB_DISABLED === '1',
    machine: null,
    host: '127.0.0.1',
    port: null,
    mcpPath: null,
    localMcpUrl: null,
    healthUrl: null,
    ngrokCommand: null,
    cloudflaredCommand: null,
    toolsCount: GEMINI_WEB_MCP_TOOLS.length,
    botsEnabled: context.runtime.parts.bots.records.enabled(),
    botCount: context.runtime.parts.bots.records.list().length,
    updatedAt: null
  }
}

export const BOT_GEMINI_WEB_METHODS = [
  defineMethod({
    name: 'bots.geminiWeb.status',
    ...notShared('workspace'),
    callers: { phone: 'refused', teammate: 'refused' },
    params: null,
    handler: async (_params, context): Promise<GeminiWebConnectorStatus> => {
      ownerOnly(context, 'Only your owner can inspect the Gemini Web Connector.')
      return buildStatus(context)
    }
  }),
  defineMethod({
    name: 'bots.geminiWeb.rotateKey',
    ...notShared('workspace'),
    callers: { phone: 'refused', teammate: 'refused' },
    params: null,
    handler: async (_params, context): Promise<GeminiWebConnectorStatus> => {
      ownerOnly(context, 'Only your owner can rotate the Gemini Web Connector key.')
      const connector = context.runtime.getGeminiWebConnector()
      if (!connector) {
        throw new InvalidArgumentError('gemini_web_connector_not_running')
      }
      const rotated = await connector.rotateSecretKey()
      if (!rotated) {
        throw new InvalidArgumentError('gemini_web_connector_not_running')
      }
      context.runtime.parts.bots.notifyBotsChanged({ kinds: ['settings'] })
      return connector.getStatus()
    }
  })
] as const
