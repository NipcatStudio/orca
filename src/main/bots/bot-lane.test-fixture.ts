import type { BotLane } from '../../shared/bots/bot-lanes'

export const laneFixture = (fields: Partial<BotLane> = {}): BotLane => ({
  id: 'lane-1',
  botId: 'bot-1',
  homeOf: 'owner',
  slug: 'tools',
  name: 'Tools',
  purpose: 'Maintain Orca tools',
  charter: 'Keep work in this lane.',
  charterRevision: 1,
  currentChatId: 'chat-one',
  state: 'active',
  sortOrder: 1,
  version: 1,
  createdAt: 1,
  updatedAt: 1,
  ...fields
})
