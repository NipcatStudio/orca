import { text } from './messages.ts'
export const TOPIC_AGENTS = [
  'claude',
  'codex',
  'antigravity',
  'grok',
  'opencode',
  'omp',
  'pi',
  'cursor',
  'hermes',
  'copilot',
  'opencode2',
  'kimi',
  'kiro',
  'aug',
  'goose',
  'kilo',
  'mimo-code',
  'gemini',
  'droid',
  'qwen-code',
  'cline',
  'devin',
  'codebuddy',
  'dsh',
  'qoder-cn'
] as const
export type TopicAgent = (typeof TOPIC_AGENTS)[number]
const topicAgents: ReadonlySet<string> = new Set(TOPIC_AGENTS)
export const TOPIC_EFFORTS = [
  'none',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent'
] as const
export type TopicEffort = (typeof TOPIC_EFFORTS)[number]
const topicEfforts: ReadonlySet<string> = new Set(TOPIC_EFFORTS)
const TOPIC_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]*$/
export const topicAgentOf = (value: unknown): TopicAgent | '' => {
  const s = text(value).trim()
  return topicAgents.has(s) ? (s as TopicAgent) : ''
}
export const topicModelOf = (value: unknown) => {
  const s = text(value).trim()
  return s && s.length <= 128 && TOPIC_MODEL_PATTERN.test(s) ? s : ''
}
export const topicEffortOf = (value: unknown): TopicEffort | '' => {
  const s = text(value).trim().toLowerCase()
  return topicEfforts.has(s) ? (s as TopicEffort) : ''
}
