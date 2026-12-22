import type { ConversationEvents } from './external-conversation-events'

export function setSeamSourceProgress(
  sourceProgress: Map<string, 'status' | 'thinking'>,
  events: ConversationEvents | null,
  source: string,
  progress?: 'off' | 'status' | 'thinking'
): void {
  if (progress && progress !== 'off') {
    sourceProgress.set(source, progress)
  } else {
    sourceProgress.delete(source)
  }
  events?.forgetProgressSource(source)
}
