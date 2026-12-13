// The process-wide facts a mounted local channel publishes: its replies are answered by Orca's
// durable outbox, its links may open in an asker's tag, and its message refs name threads it may
// leave. Mounting a provider (or the one that takes its source over) replaces them together.
import { registerOutboxSource } from '../../shared/agent-session/journal/journal-connector-reply'
import { registerLocalChannelLinkHosts } from '../../shared/connector-message-asker'
import type {
  LocalChannelDescriptor,
  LocalChannelProvider
} from '../../shared/connectors/local-channel-contract'
import { registerLocalChannelThreadRefs } from './external-conversation-leave-eligibility'

export type LocalChannelFacts = {
  /** Publishes the mounted provider's facts, dropping the previous one's first. */
  remount(source: string, provider: LocalChannelProvider, descriptor?: LocalChannelDescriptor): void
  drop(source: string): void
}

export function localChannelFacts(): LocalChannelFacts {
  const outbox = new Map<string, () => void>()
  const linkHosts = new Map<string, () => void>()
  const threadRefs = new Map<string, () => void>()
  const drop = (source: string): void => {
    outbox.get(source)?.()
    outbox.delete(source)
    linkHosts.get(source)?.()
    linkHosts.delete(source)
    threadRefs.get(source)?.()
    threadRefs.delete(source)
  }
  return {
    remount(source, provider, descriptor) {
      drop(source)
      const shown = descriptor ?? provider.descriptor
      if (shown?.capabilities.outbox) {
        outbox.set(source, registerOutboxSource(source))
      }
      if (shown?.linkHosts && shown.linkHosts.length > 0) {
        linkHosts.set(source, registerLocalChannelLinkHosts(source, shown.linkHosts))
      }
      const threadKeyOfRef = provider.threadKeyOfRef?.bind(provider)
      if (shown?.capabilities.leaveThread && threadKeyOfRef) {
        threadRefs.set(source, registerLocalChannelThreadRefs(source, threadKeyOfRef))
      }
    },
    drop
  }
}
