import type { BotItemsRemote } from './bot-items-ops'
import type { ActionMailEvents } from './bot-item-mail-outbox'
import type { BotItemMail } from './bot-items-schema'

/** Receipt snapshots live for one page only. A regrouping always gets a fresh snapshot. */
export type BotItemDelivery = BotItemMail & {
  actionEvents?: ActionMailEvents
  receipts?: Map<ActionMailEvents, ReadonlySet<number>>
}
export type BotItemMailResult = boolean | ReadonlySet<number>
export type SendBotItemMail = (mail: BotItemDelivery) => Promise<BotItemMailResult>

/** A failure resolving a recipient or claiming uploads, before any insert was attempted. */
export class BotItemMailNotInserted extends Error {}

/** Send every page of owed item mail, moving past a mail that fails so the rest still go. */
export async function sendOwedBotItemMailOnce(
  store: BotItemsRemote,
  sendMail: SendBotItemMail,
  onError: (error: unknown) => void
): Promise<void> {
  const deliver = async (mails: BotItemDelivery[]) => {
    const sent: number[] = []
    const refused = new Set<number>()
    const receipts: BotItemDelivery['receipts'] = new Map()
    for (const mail of mails) {
      let result: BotItemMailResult = false
      try {
        result = await sendMail({ ...mail, receipts })
      } catch (error) {
        onError(error)
        // Never split an uncertain insert. Leave it owed for reconciliation.
        if (!(error instanceof BotItemMailNotInserted)) {
          continue
        }
      }
      for (const { event } of mail.changes) {
        if (result === true || (result && result.has(event.id))) {
          sent.push(event.id)
        } else {
          refused.add(event.id)
        }
      }
    }
    if (sent.length > 0) {
      await store.markMailSent(sent)
    }
    return refused
  }
  let after = 0
  for (;;) {
    const { mails, through } = await store.owedMail(after)
    if (through === null) {
      return
    }
    const refused = await deliver(mails)
    if (refused.size) {
      // Even A → B → A invalidates admission. Re-group just this page’s refused events once.
      const fresh = (await store.owedMail(after)).mails
      await deliver(
        fresh.flatMap((mail) => {
          const changes = mail.changes.filter((change) => refused.has(change.event.id))
          const first = changes[0]
          return first ? [{ ...mail, id: first.event.id, chatId: first.item.chatId, changes }] : []
        })
      )
    }
    after = through
  }
}
