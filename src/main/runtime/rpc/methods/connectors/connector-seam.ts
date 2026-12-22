import type { ExternalConversationSeam } from '../../../../external-conversations/external-conversation-seam'
import type { RuntimeBotsPart } from '../../../agent-session/runtime-bots-part'

export function requireSeam(runtime: {
  parts: { bots: Pick<RuntimeBotsPart, 'getExternalConversationSeam'> }
}): ExternalConversationSeam {
  const seam = runtime.parts.bots.getExternalConversationSeam()
  if (!seam) {
    throw new Error('connectors_disabled')
  }
  return seam
}
