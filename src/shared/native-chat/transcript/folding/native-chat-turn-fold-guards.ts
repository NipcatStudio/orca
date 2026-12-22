import type { NativeChatBlock } from '../../native-chat-types'

/** Hosts store a failed hook as a red row carrying the hook's frame; the turn itself completed. */
export function isFailedHookBlock(block: NativeChatBlock): boolean {
  const frame = block.type === 'text' && block.tone === 'error' ? block.providerFrame : undefined
  return (
    (frame?.provider === 'codex' && frame.kind === 'notification:hook/completed') ||
    (frame?.provider === 'claude' && frame.kind === 'message:system:hook_response')
  )
}

/** A failure about a reply that finished (calls it could not check) explains the turn like Orca's
 *  stop row: it stays visible and leaves that reply the turn's answer. */
export function reportsOnFinishedReply(block: NativeChatBlock): boolean {
  return block.type === 'text' && block.failure?.kind === 'permissionCheckUnavailable'
}
