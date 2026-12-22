import type { LocalChannelRegistry } from './local-channel-registry'

type ReplyDrainer = { repliesFilled(): void } | null | undefined

export type ReplyDrainers = {
  parts: {
    bots: {
      getConnectorCloud?: () => ReplyDrainer
      telegramHost?: ReplyDrainer
      larkHost?: ReplyDrainer
      imessageHost?: ReplyDrainer
      chatAppHostLifecycle?: ReplyDrainer
    }
  }
  getLocalChannelRegistry?: () => Pick<LocalChannelRegistry, 'drainAllReplies'> | null | undefined
}

/** Wakes every drainer of the shared reply outbox; one failing drainer never blocks the rest. */
export function wakeReplyDrainers(runtime: ReplyDrainers): void {
  try {
    const draining = runtime.getLocalChannelRegistry?.()?.drainAllReplies()
    void draining?.catch((error: unknown) => {
      console.warn('[local-channel] failed to drain replies', error)
    })
  } catch (error) {
    console.warn('[local-channel] failed to drain replies', error)
  }
  const { bots } = runtime.parts
  for (const wake of [
    () => bots.getConnectorCloud?.()?.repliesFilled(),
    () => bots.telegramHost?.repliesFilled(),
    () => bots.larkHost?.repliesFilled(),
    () => bots.imessageHost?.repliesFilled(),
    () => bots.chatAppHostLifecycle?.repliesFilled()
  ]) {
    try {
      wake()
    } catch (error) {
      console.warn('[connector] failed to drain replies', error)
    }
  }
}
