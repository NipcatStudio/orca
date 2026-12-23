import { BOT_WORK_CHOICE_DEFAULTS } from '#shared/bots/settings/bot-work-choices'
import { botWorkChoiceTexts } from '#shared/bots/settings/bot-work-choice-texts'
import { describe, expect, it } from 'vitest'
import { readInboxReply } from '../runtime/orchestration/db/messages/inbox-reply-read'
import { sendOwedBotItemMailOnce } from './items/bot-item-owed-mail'
import { itemRecipientChatId, laneRecipientChatId } from './bot-lane-mail'
import { CLEAR, HOME, OLD, routingFixture } from './bot-lane-routing.test-fixture'
import { botItemMailId, sendBotItemMail } from '../runtime/rpc/methods/bots/items/items-mail'
import { botItemChangeMail } from './items/bot-items-mail-text'

describe('bot item same-session self-echo elimination and cross-session delivery', () => {
  it('writes mail = null when a lane modifies, links, closes, or self-assigns its own item', async () => {
    const { runtime, items, remote, db } = routingFixture()
    // Item originally created in OLD, then assigned to lane-1 whose current active lineage root is NEW (running CLEAR).
    const lane = runtime.parts.host.requireStore().getBotLanes!().lanes.find(
      (entry) => entry.id === 'lane-1'
    )!
    const activeLaneRoot = laneRecipientChatId(runtime, lane)!
    expect(activeLaneRoot).toBe(lane.currentChatId)
    const laneActor = { kind: 'bot' as const, botId: 'bot-1', chatId: activeLaneRoot }

    const { uid } = items.add(
      {
        ownerBotId: 'bot-1',
        chatId: OLD,
        laneId: 'lane-1',
        source: { kind: 'chat', title: 'Original' },
        title: 'Lane-owned task',
        status: 'planned',
        links: []
      },
      { kind: 'bot', botId: 'bot-1', chatId: OLD },
      1_000
    )

    const targetChatId = itemRecipientChatId(runtime, items.get(uid)!)
    expect(targetChatId).toBe(activeLaneRoot)

    // Same-lane comment, status set, link, linkStartedWorker, and close all suppress outbox generation at write time.
    items.comment(uid, 'Progress note from owning lane.', laneActor, [], 1_100, targetChatId)
    items.set(uid, { status: 'working', targetChatId }, laneActor, 1_200)
    items.link(
      uid,
      [{ kind: 'url', ref: 'https://example.com/spec' }],
      laneActor,
      {},
      1_300,
      [],
      targetChatId
    )
    items.linkStartedWorker(
      uid,
      'ctx_lane_worker',
      { botId: 'bot-1', chatId: activeLaneRoot },
      1_400,
      targetChatId
    )
    items.close(uid, 'done', 'Completed inside lane', laneActor, undefined, 1_500, {
      targetChatId
    })

    // Same-lane self-assignment of an unassigned item also suppresses outbox generation.
    const { uid: pulledUid } = items.add(
      {
        ownerBotId: 'bot-1',
        chatId: HOME,
        source: { kind: 'home', title: 'Home Chat' },
        title: 'Pulled into active lane by that lane',
        status: 'working',
        links: []
      },
      { kind: 'bot', botId: 'bot-1', chatId: HOME },
      2_000
    )
    items.set(
      pulledUid,
      {
        laneId: 'lane-1',
        targetChatId: HOME,
        laneTargetChatId: activeLaneRoot
      },
      laneActor,
      2_100
    )

    expect(items.owedMail(0).mails).toEqual([])
    await sendOwedBotItemMailOnce(
      remote,
      (mail) => sendBotItemMail(runtime, mail),
      (error) => {
        throw error
      }
    )
    expect(readInboxReply(db, { limit: 10 }).messages).toEqual([])
  })

  it('suppresses legacy/recovery same-session reassigned_lane mail while delivering cross-session lane handoffs and owner updates', async () => {
    const { runtime, items, remote, db } = routingFixture()
    Object.assign(runtime.parts.bots.botItems, {
      chatSource: () => ({ kind: 'chat' as const, title: 'Chat' }),
      owningChat: ({ chatId }: { chatId: string }) => ({
        id: chatId,
        kind: 'chat' as const,
        title: 'Chat'
      })
    })
    const woke: string[] = []
    runtime.parts.mail.notifyMessageArrived = (to: string) => {
      woke.push(to)
    }

    const lane = runtime.parts.host.requireStore().getBotLanes!().lanes.find(
      (entry) => entry.id === 'lane-1'
    )!
    const laneRoot = lane.currentChatId!
    const homeActor = { kind: 'bot' as const, botId: 'bot-1', chatId: HOME }
    const laneActor = { kind: 'bot' as const, botId: 'bot-1', chatId: laneRoot }

    // 1. Simulate a pre-existing owed reassigned_lane event written by lane-1 to itself (without laneTargetChatId).
    const { uid: selfUid } = items.add(
      {
        ownerBotId: 'bot-1',
        chatId: OLD,
        source: { kind: 'chat', title: 'Old' },
        title: 'Legacy self-assigned item',
        status: 'working',
        links: []
      },
      { kind: 'bot', botId: 'bot-1', chatId: OLD },
      3_000
    )
    items.set(selfUid, { laneId: 'lane-1' }, laneActor, 3_100)
    expect(items.owedMail(0).mails).toHaveLength(1)
    await sendOwedBotItemMailOnce(
      remote,
      (mail) => sendBotItemMail(runtime, mail),
      (error) => {
        throw error
      }
    )
    expect(items.owedMail(0).mails).toEqual([])
    expect(readInboxReply(db, { limit: 10 }).messages).toEqual([])
    expect(woke).toEqual([])

    // 2. Cross-session reassigned_lane from Home Chat -> lane-1 MUST owe mail and wake lane-1's live session (CLEAR).
    const { uid: crossUid } = items.add(
      {
        ownerBotId: 'bot-1',
        chatId: HOME,
        source: { kind: 'home', title: 'Home Chat' },
        title: 'Cross-lane handoff task',
        status: 'working',
        links: []
      },
      homeActor,
      4_000
    )
    items.set(
      crossUid,
      {
        laneId: 'lane-1',
        targetChatId: HOME,
        laneTargetChatId: laneRoot
      },
      homeActor,
      4_100
    )
    expect(items.owedMail(0).mails).toHaveLength(1)
    await sendOwedBotItemMailOnce(
      remote,
      (mail) => sendBotItemMail(runtime, mail),
      (error) => {
        throw error
      }
    )
    expect(items.owedMail(0).mails).toEqual([])
    expect(woke).toEqual([`orca_session_id:${CLEAR}`])
    const delivered = readInboxReply(db, { limit: 10 }).messages
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toMatchObject({
      to_handle: `orca_session_id:${CLEAR}`,
      subject: expect.stringContaining('reassigned it to this lane')
    })

    // 3. Owner comment on lane-1's item routes to CLEAR and uses the single-turn self-contained hint.
    items.ownerComment(crossUid, 'Ship when checks pass.', { kind: 'owner' }, [], 5_000)
    const [ownerOwed] = items.owedMail(0).mails
    const rendered = botItemChangeMail(
      ownerOwed!.changes,
      botWorkChoiceTexts(BOT_WORK_CHOICE_DEFAULTS)
    )
    expect(rendered?.body).toContain('Summary above includes the full change')
    expect(rendered?.body).not.toContain('Check with `orca bot item show <n>` before acting:')
    expect(await sendBotItemMail(runtime, ownerOwed!)).toBe(true)
    items.markMailSent(ownerOwed!.changes.map(({ event }) => event.id))
    expect(db.inbox.getMessageById(botItemMailId(ownerOwed!.id))?.to_handle).toBe(
      `orca_session_id:${CLEAR}`
    )

    // 4. [P1-1] Cross-session ordinary item updates by the SAME bot (Home commenting, changing status,
    // and linking on Lane A's item without reassigning) MUST deliver mail and wake Lane A (CLEAR).
    woke.length = 0
    items.comment(crossUid, 'Home follow-up context for Lane A.', homeActor, [], 5_100, laneRoot)
    const [commentOwed] = items.owedMail(0).mails
    expect(commentOwed).toBeDefined()
    expect(await sendBotItemMail(runtime, commentOwed!)).toBe(true)
    items.markMailSent(commentOwed!.changes.map(({ event }) => event.id))
    expect(db.inbox.getMessageById(botItemMailId(commentOwed!.id))?.to_handle).toBe(
      `orca_session_id:${CLEAR}`
    )
    expect(woke).toEqual([`orca_session_id:${CLEAR}`])

    woke.length = 0
    items.set(
      crossUid,
      { status: 'waiting', note: 'Waiting on CI checks', targetChatId: laneRoot },
      homeActor,
      5_200
    )
    const [statusOwed] = items.owedMail(0).mails
    expect(statusOwed).toBeDefined()
    expect(await sendBotItemMail(runtime, statusOwed!)).toBe(true)
    items.markMailSent(statusOwed!.changes.map(({ event }) => event.id))
    expect(db.inbox.getMessageById(botItemMailId(statusOwed!.id))?.to_handle).toBe(
      `orca_session_id:${CLEAR}`
    )
    expect(woke).toEqual([`orca_session_id:${CLEAR}`])

    woke.length = 0
    items.link(
      crossUid,
      [{ kind: 'pr', ref: 'example-org/sample-repo#88' }],
      homeActor,
      {},
      5_300,
      [],
      laneRoot
    )
    const [linkOwed] = items.owedMail(0).mails
    expect(linkOwed).toBeDefined()
    expect(await sendBotItemMail(runtime, linkOwed!)).toBe(true)
    items.markMailSent(linkOwed!.changes.map(({ event }) => event.id))
    expect(db.inbox.getMessageById(botItemMailId(linkOwed!.id))?.to_handle).toBe(
      `orca_session_id:${CLEAR}`
    )
    expect(woke).toEqual([`orca_session_id:${CLEAR}`])

    // 5. Same-root rotated /clear child session (CLEAR -> chatRootOf === laneRoot) still suppresses self-echo,
    // while an unresolvable actor root conservatively preserves delivery.
    woke.length = 0
    const rotatedLaneActor = { kind: 'bot' as const, botId: 'bot-1', chatId: CLEAR }
    items.comment(crossUid, 'Legacy outbox row from rotated session', rotatedLaneActor, [], 5_400)
    const [sameRootOwed] = items.owedMail(0).mails
    expect(await sendBotItemMail(runtime, sameRootOwed!)).toBe(true)
    items.markMailSent(sameRootOwed!.changes.map(({ event }) => event.id))
    expect(db.inbox.getMessageById(botItemMailId(sameRootOwed!.id))).toBeUndefined()
    expect(woke).toEqual([])

    const originalChatRootOf = runtime.parts.bots.botItems.chatRootOf
    runtime.parts.bots.botItems.chatRootOf = (id: string) => {
      if (id === 'unresolvable-chat') {
        throw new Error('lineage lookup failed')
      }
      return originalChatRootOf(id)
    }
    items.comment(
      crossUid,
      'Conservative delivery when actor root fails lookup',
      { kind: 'bot', botId: 'bot-1', chatId: 'unresolvable-chat' },
      [],
      5_500,
      laneRoot
    )
    const [fallbackOwed] = items.owedMail(0).mails
    expect(await sendBotItemMail(runtime, fallbackOwed!)).toBe(true)
    items.markMailSent(fallbackOwed!.changes.map(({ event }) => event.id))
    expect(db.inbox.getMessageById(botItemMailId(fallbackOwed!.id))?.to_handle).toBe(
      `orca_session_id:${CLEAR}`
    )
  })
})
