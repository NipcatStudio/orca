// Who may make a bot leave its thread, as Orca marks each delivery: a person who can ask the
// bot, writing in that very thread.
import {
  isSlackChannelThread,
  slackPlaceOfRef,
  slackThreadKeyOf,
  type SlackConversationLike
} from '../../shared/connectors/slack-mirror-state'

/** A locally hosted channel's own message-ref reader, registered while its provider is mounted. */
const LOCAL_THREAD_REF_RESOLVERS = new Map<
  string,
  (messageRef: string | undefined) => string | null | Promise<string | null>
>()

/** Tells the leave checks how a locally hosted channel reads its message refs. */
export function registerLocalChannelThreadRefs(
  source: string,
  resolve: (messageRef: string | undefined) => string | null | Promise<string | null>
): () => void {
  LOCAL_THREAD_REF_RESOLVERS.set(source, resolve)
  return () => {
    if (LOCAL_THREAD_REF_RESOLVERS.get(source) === resolve) {
      LOCAL_THREAD_REF_RESOLVERS.delete(source)
    }
  }
}

/** Whether a channel's conversations have threads a bot can leave. */
export function isThreadedChannel(source: string): boolean {
  return source === 'slack' || LOCAL_THREAD_REF_RESOLVERS.has(source)
}

/** The Slack channel thread a message ref (`slack:T:C:thread:ts`) is in, as `T:C:thread`; null for
 *  DMs or any other ref. */
export function slackThreadOfRef(messageRef: string | undefined): string | null {
  const place = slackPlaceOfRef(messageRef)
  return place?.threadTs && !place.channelId.startsWith('D')
    ? `${place.teamId}:${place.channelId}:${place.threadTs}`
    : null
}

type Asker = Parameters<typeof askedInThread>[0]

/** Whether a person who can ask the bot wrote it, in the thread `externalId`
 *  names: never another app, nor an Orca bot writing for someone. */
export function askedInThread(
  asker: {
    role: string
    app?: true
    via?: unknown
    messageRef?: string
  },
  conversation: SlackConversationLike
): boolean {
  const threadKey = isSlackChannelThread(conversation) ? slackThreadKeyOf(conversation) : null
  return (
    threadKey !== null &&
    (asker.role === 'owner' || asker.role === 'member') &&
    !asker.app &&
    !asker.via &&
    slackThreadOfRef(asker.messageRef) === threadKey
  )
}

export function mayAsk(asker: Asker): boolean {
  return (asker.role === 'owner' || asker.role === 'member') && !asker.app && !asker.via
}

/** A delivery's mark that its turn may leave the bot's thread: only when a person who can ask
 *  the bot there wrote every message of its batch, as Orca found when it delivered it. */
export async function leaveEligibleBatch(
  link: SlackConversationLike & { bot?: unknown },
  head: Asker | undefined,
  later: readonly { asker?: Asker }[] = []
) {
  const askers = [head, ...later.map((each) => each.asker)]
  const eligible = { leaveEligible: true as const }
  if (!link.bot || !isThreadedChannel(link.source)) {
    return {}
  }
  if (link.source === 'slack') {
    return askers.every((asker) => asker && askedInThread(asker, link)) ? eligible : {}
  }
  const resolve = LOCAL_THREAD_REF_RESOLVERS.get(link.source)
  if (!resolve) {
    return {}
  }
  return Promise.all(
    askers.map(async (asker) =>
      Boolean(
        asker &&
        mayAsk(asker) &&
        asker.messageRef &&
        (await resolve(asker.messageRef)) === link.externalId
      )
    )
  )
    .then((results) => (results.every(Boolean) ? eligible : {}))
    .catch(() => ({}))
}
