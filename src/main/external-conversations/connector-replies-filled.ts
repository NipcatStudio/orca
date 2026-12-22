import type { LocalChannelRegistry } from './local-channel-registry'

type ReplyDrainer = { repliesFilled(): void } | null | undefined

export type ReplyDrainers = {
  getConnectorCloud?: () => ReplyDrainer
  getLocalChannelRegistry?: () => Pick<LocalChannelRegistry, 'drainAllReplies'> | null | undefined
  telegramHost?: ReplyDrainer
  larkHost?: ReplyDrainer
  imessageHost?: ReplyDrainer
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
    () => runtime.getConnectorCloud?.()?.repliesFilled(),
    () => runtime.telegramHost?.repliesFilled(),
    () => runtime.larkHost?.repliesFilled(),
    () => runtime.imessageHost?.repliesFilled()
  ]) {
    try {
      wake()
    } catch (error) {
      console.warn('[connector] failed to drain replies', error)
    }
  }
}
