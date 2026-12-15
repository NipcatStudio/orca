import { describe, expect, it } from 'vitest'
import { sendOwedBotItemMailOnce } from './bot-item-owed-mail'
import { itemRecipientChatId, laneRecipientChatId } from './bot-lane-mail'
import { CLEAR, HOME, OLD, routingFixture } from './bot-lane-routing.test-fixture'
import { botItemMailId, sendBotItemMail } from '../runtime/rpc/methods/bots-items-mail'
import { botItemChangeMail } from './bot-items-mail-text'

describe('bot item same-session self-echo elimination and cross-session delivery', () => {
  it('writes mail = null when a lane modifies, links, closes, or self-assigns its own item', async () => {
    const { runtime, items, remote, db } = routingFixture()
    // Item originally created in OLD, then assigned to lane-1 whose current active lineage root is NEW (running CLEAR).
    const lane = runtime.requireStore().getBotLanes!().lanes.find((entry) => entry.id === 'lane-1')!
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
    expect(db.getInbox(10)).toEqual([])
  })

  it('suppresses legacy/recovery same-session reassigned_lane mail while delivering cross-session lane handoffs and owner updates', async () => {
    const { runtime, items, remote, db } = routingFixture()
    Object.assign(runtime.botItems, {
      chatSource: () => ({ kind: 'chat' as const, title: 'Chat' }),
      owningChat: ({ chatId }: { chatId: string }) => ({
        id: chatId,
        kind: 'chat' as const,
        title: 'Chat'
      })
    })
    const woke: string[] = []
    runtime.notifyMessageArrived = (to: string) => {
      woke.push(to)
    }

    const lane = runtime.requireStore().getBotLanes!().lanes.find((entry) => entry.id === 'lane-1')!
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
    expect(db.getInbox(10)).toEqual([])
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
    const delivered = db.getInbox(10)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toMatchObject({
      to_handle: `orca_session_id:${CLEAR}`,
      subject: expect.stringContaining('reassigned it to this lane')
    })

    // 3. Owner comment on lane-1's item routes to CLEAR and uses the single-turn self-contained hint.
    items.ownerComment(crossUid, 'Ship when checks pass.', { kind: 'owner' }, [], 5_000)
    const [ownerOwed] = items.owedMail(0).mails
    const rendered = botItemChangeMail(ownerOwed!.changes)
    expect(rendered?.body).toContain('Summary above includes the full change')
    expect(rendered?.body).not.toContain('Check with `orca bot item show <n>` before acting:')
    expect(await sendBotItemMail(runtime, ownerOwed!)).toBe(true)
    expect(db.getMessageById(botItemMailId(ownerOwed!.id))?.to_handle).toBe(
      `orca_session_id:${CLEAR}`
    )
  })
})
