import type { LocalChannelRegistry } from './local-channel-registry'

type ReplyDrainer = { repliesFilled(): void } | null | undefined

export type ReplyDrainers = {
  parts: {
    bots: {
      getConnectorCloud?: () => ReplyDrainer
      telegramHost?: ReplyDrainer
      larkHost?: ReplyDrainer
      imessageHost?: ReplyDrainer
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
  for (const wake of [
    () => runtime.parts.bots.getConnectorCloud?.()?.repliesFilled(),
    () => runtime.parts.bots.telegramHost?.repliesFilled(),
    () => runtime.parts.bots.larkHost?.repliesFilled(),
    () => runtime.parts.bots.imessageHost?.repliesFilled()
  ]) {
    try {
      wake()
    } catch (error) {
      console.warn('[connector] failed to drain replies', error)
    }
  }
}
