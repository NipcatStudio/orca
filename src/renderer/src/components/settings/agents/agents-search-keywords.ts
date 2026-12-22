import { getAgentCatalog } from '@/lib/agent-catalog/agent-catalog'
import { searchKeywords, uniqueKeywords } from '../search/settings-search-keywords'

export function buildAgentSettingsKeywords(): string[] {
  const keywords = searchKeywords([
    ['auto.components.settings.agents.search.96ba2373b6', 'agent'],
    ['auto.components.settings.agents.search.d8f3a8b8a0', 'default'],
    ['auto.components.settings.agents.search.167daeb5e9', 'command'],
    ['auto.components.settings.agents.search.be59907510', 'override'],
    ['auto.components.settings.agents.search.a6d594c17d', 'install'],
    ['auto.components.settings.agents.search.f2932bf22b', 'detected'],
    ['auto.components.settings.agents.search.2afd3b5858', 'enable'],
    ['auto.components.settings.agents.search.60393e1b17', 'disable'],
    ['auto.components.settings.agents.search.2e188c771c', 'hide'],
    ['auto.components.settings.agents.search.87fffe6c20', 'show'],
    ['auto.components.settings.agents.search.permission', 'permission'],
    ['auto.components.settings.agents.search.permissions', 'permissions'],
    ['auto.components.settings.agents.search.yolo', 'yolo', { englishOnly: true }],
    ['auto.components.settings.agents.search.manual', 'manual'],
    ['settings.agents.permissionEachOwn', "Each agent's own settings"],
    ['components.native-chat.composer.permissionFullAccess', 'Full access'],
    ['settings.agents.approveForMe', 'approve for me'],
    ['auto.components.settings.agents.search.e2b7c0dcd7', 'github', { englishOnly: true }]
  ])

  for (const agent of getAgentCatalog()) {
    keywords.push(...expandAgentSearchText(agent.id), ...expandAgentSearchText(agent.label))
    keywords.push(...expandAgentSearchText(agent.cmd))
  }

  return uniqueKeywords(keywords)
}

function expandAgentSearchText(value: string): string[] {
  const spaced = value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_]+/g, ' ')
    .trim()

  return spaced === value ? [value] : [value, spaced]
}
