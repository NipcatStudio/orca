import type { AgentSessionRecord } from '../../shared/agent-session/lifecycle/agent-session-record'
import type { Bot } from '../../shared/bot-types'
import { BoundedMap } from '../../shared/collections/bounded-map'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import { sessionHostMcpDelivered } from '../mcp-servers/session-host-mcp-delivery'
import {
  createSessionLaunchedToolsStore,
  sessionHostMcpChanges,
  sessionLaunchToolsChanged,
  sessionLaunchToolsOutdated,
  sessionMcpLaunchTools
} from '../mcp-servers/session-mcp-launch'
import type { StructuredAgentSessionRuntimeDeps } from '../runtime/agent-session/installation/structured-agent-session-runtime-contract'

/** Bot orchestration chats (Home Chat and orchestration Lanes) scope MCP servers to the bot's own
 *  home folder (`folder:<id>`) instead of inheriting a bound code repository's heavy dev MCP set.
 *  Workers spawned into code worktrees have `bot === null` and still mount the full project MCPs. */
export function botOrchestrationMcpWorkspaceKey(bot: Pick<Bot, 'folderWorkspaceId'>): string {
  return folderWorkspaceKey(bot.folderWorkspaceId)
}

export function createBotSessionMcpWiring(deps: {
  botOfRecord: (record: AgentSessionRecord) => Bot | null
  botById: (botId: string) => Bot | undefined
  hostFolder?: string
}): Pick<StructuredAgentSessionRuntimeDeps, 'resolveSessionToolServers' | 'launchTools'> &
  Required<Pick<StructuredAgentSessionRuntimeDeps, 'resolveSessionToolServers' | 'launchTools'>> {
  const launchedTools = createSessionLaunchedToolsStore()
  const launchedBotIds = new BoundedMap<string, string>({ maxEntries: 2_000 })
  const botKey = (sessionId: string): string | undefined => {
    const bot = deps.botById(launchedBotIds.get(sessionId) ?? '')
    return bot ? botOrchestrationMcpWorkspaceKey(bot) : undefined
  }

  return {
    resolveSessionToolServers: async (record, launchDirectory, relays, spawnToken) => {
      const bot = deps.botOfRecord(record)
      const { tools, launched } = await sessionMcpLaunchTools(bot, record, launchDirectory, {
        relays,
        ...(spawnToken ? { spawnToken } : {}),
        ...(deps.hostFolder ? { hostFolder: deps.hostFolder } : {}),
        isHostMcpEnabled: () => deps.botOfRecord(record)?.hostMcpServers === true,
        ...(bot ? { workspaceKey: botOrchestrationMcpWorkspaceKey(bot) } : {})
      })
      launchedTools.set(record.sessionId, launched)
      if (launched && bot) {
        launchedBotIds.set(record.sessionId, bot.id)
      } else {
        launchedBotIds.delete(record.sessionId)
      }
      return tools
    },
    launchTools: {
      changed: async (id) => {
        const l = launchedTools.get(id)
        return l ? sessionLaunchToolsChanged(l, sessionHostMcpDelivered(id), botKey(id)) : false
      },
      outdated: (id) => {
        const l = launchedTools.get(id)
        return l !== undefined && sessionLaunchToolsOutdated(l)
      },
      hostChanges: async (id) => {
        const l = launchedTools.getWithServers(id)
        return l ? sessionHostMcpChanges(l, sessionHostMcpDelivered(id), botKey(id)) : new Map()
      }
    }
  }
}
