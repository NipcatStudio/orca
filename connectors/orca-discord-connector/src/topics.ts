import { MessageFlags } from 'discord.js'
import { laneNameOf, source, Problem, type Host, type Item, type ItemEvent } from './config.ts'
import { ask, groupFor, orcaArchiveEdit, questionsOf } from './buttons.ts'
import type { Discord } from './discord.ts'
import { filename, hash } from './media.ts'
import { clipText, outgoing, safeText, type FilePart } from './markdown.ts'
import { record, text } from './messages.ts'
import { rootContent, type Root } from './root.ts'
import type { State, Topic } from './state.ts'

type Forum = Pick<
  Discord,
  'create' | 'update' | 'archive' | 'send' | 'edit' | 'editCard' | 'react'
> &
  Partial<Pick<Discord, 'config' | 'onWarn' | 'channelsFor'>>
export function echo(event: ItemEvent) {
  if (event.kind !== 'commented' || text(event.data.requestId).startsWith('discord:msg:')) {
    return null
  }
  const body = text(event.data.text)
  if (event.actor.kind !== 'owner') {
    return body
  }
  const quoted = body
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n')
  return `${quoted}\n-# 来自 Orca`
}
export function overview(item: Item, lane?: string | readonly Record<string, unknown>[] | null) {
  const status = item.status === 'working' ? 'in_progress' : item.status
  const waitReason = text(record(item).waitReason).trim()
  const root: Root = {
    name: clipText(safeText(`#${item.number} ${item.title}`).replace(/\s+/g, ' '), 100),
    content: rootContent({
      number: item.number,
      title: item.title,
      description: item.description ?? '',
      doneMeans: item.doneMeans ?? '',
      lane: laneNameOf(item, lane),
      waitReason: status === 'waiting' ? waitReason : ''
    })
  }
  return {
    root,
    status,
    digest: hash(JSON.stringify({ v: 6, status, root })),
    closed: Number(status === 'done' || status === 'canceled')
  }
}
export async function syncRoot(
  state: State,
  api: Pick<Forum, 'create' | 'update' | 'react'>,
  item: Item,
  account: string,
  lane?: string | readonly Record<string, unknown>[] | null
) {
  const { root, status, digest, closed } = overview(item, lane)
  let topic = state.topic(item.uid)
  if (!topic) {
    if (closed) {
      return null
    }
    const thread = await api.create(root, status)
    topic = { thread, root: thread, uid: item.uid, cursor: 0, closed: 0, digest }
    state.save(topic)
    state.accept(thread, thread)
    state.bind({ channel: thread, external: `${account}:${thread}`, message: thread, thread: 1 })
  } else if (topic.digest !== digest) {
    const reopened = topic.closed === 1 && !closed
    topic.root = await api.update(topic.thread, topic.root, root, status)
    state.bind({
      channel: topic.thread,
      external: `${account}:${topic.thread}`,
      message: topic.root,
      thread: 1
    })
    topic.digest = digest
    topic.closed = 0
    state.save(topic)
    if (reopened) {
      try {
        await api.react(topic.thread, topic.root, '✅', true)
      } catch {
        // Best effort: the reaction may already be gone or Add Reactions may be missing.
      }
    }
  }
  return topic
}
export async function finishTopic(
  state: State,
  api: Pick<Forum, 'react' | 'archive'>,
  item: Item,
  topic: Topic
) {
  const { closed, status } = overview(item)
  if (closed && !topic.closed) {
    if (status === 'done') {
      try {
        await api.react(topic.thread, topic.root, '✅')
      } catch {
        // Missing Add Reactions must never block archiving or syncing.
      }
    }
    await api.archive(topic.thread)
    topic.closed = 1
    state.save(topic)
  }
}
export async function fileFromHost(host: Host, path: string) {
  const file = await host.call('channel.attachments.read', { path })
  return { name: filename(file.name), attachment: Buffer.from(file.bytes, 'base64') }
}
async function eventFiles(host: Host, event: ItemEvent) {
  const files: FilePart[] = []
  for (const field of [event.data.images, event.data.files]) {
    if (Array.isArray(field)) {
      for (const file of field) {
        const path = text(record(file).path)
        if (path) {
          files.push(await fileFromHost(host, path))
        }
      }
    }
  }
  return files
}
async function laneNameFor(host: Host, item: Item) {
  const direct = text(record(item).laneName)
  if (direct) {
    return direct
  }
  const laneId = text(record(item).laneId)
  if (!laneId) {
    return ''
  }
  try {
    const result = await host.call('channel.botItems.lanes', { botId: item.ownerBotId })
    return laneNameOf(item, Array.isArray(result.lanes) ? result.lanes : [])
  } catch {
    return ''
  }
}
export async function syncTopic(
  state: State,
  api: Forum,
  host: Host,
  account: string,
  owners: string[],
  item: Item,
  clearReceipts?: (external: string) => Promise<void>
) {
  if (state.botId && state.botId !== item.ownerBotId) {
    throw new Problem('Item belongs to another Bot.')
  }
  const prior = state.topic(item.uid)
  if (
    prior &&
    (state.get(`mute:${prior.thread}`) === '1' ||
      (
        await host.call('channel.seam.readMute', {
          source,
          externalId: `${account}:${prior.thread}`
        })
      ).muted)
  ) {
    return
  }
  const laneName = await laneNameFor(host, item)
  const topic = await syncRoot(state, api, item, account, laneName)
  if (!topic) {
    return
  }
  const external = `${account}:${topic.thread}`
  const route = { external, channel: topic.thread, message: topic.root, thread: 1 }
  const question = item.status === 'needs_you' ? item.questionEvent : null
  const key = `question:${item.uid}`
  const previous = state.get(key)
  const settleAsk = async (questionId: string, reply?: string) => {
    const group = groupFor(external, { uid: item.uid, question: questionId })
    const message = state.sent(`ask:${group}`)
    if (!message || state.decided(group)) {
      return
    }
    const prompt = state.get(`askPrompt:${group}`) || item.title
    const input = { prompt, reply, channel: topic.thread, message }
    await api.editCard(topic.thread, message, (v2) => orcaArchiveEdit(state, group, input, v2))
    state.claim(group, 'orca')
  }
  const askItem = async (event: ItemEvent) => {
    const askData = record(event.data.ask)
    const questions = questionsOf(askData.questions)
    const fallback = text(event.data.text) || item.title
    const single = questions.length === 1 ? questions[0] : undefined
    const options = single?.options ?? []
    const prompt = single?.prompt || fallback
    await ask(
      state,
      api,
      owners,
      route,
      { uid: item.uid, question: String(event.id) },
      fallback,
      single?.multi ? [] : options,
      {
        prompt,
        context: text(askData.context) || (questions.length ? '' : fallback),
        ...(questions.length ? { questions } : {})
      }
    )
    state.set(key, String(event.id))
  }
  // A status transition can arrive after its question comment was already mirrored.
  if (question && question <= topic.cursor && previous !== String(question)) {
    const { events } = await host.call('channel.botItems.events', {
      itemUid: item.uid,
      afterEventId: question - 1,
      limit: 1
    })
    if (events[0]?.id === question) {
      await askItem(events[0])
    }
  }
  let replied = false
  let ownerReply = ''
  while (topic.cursor < item.lastEventId) {
    const { events } = await host.call('channel.botItems.events', {
      itemUid: item.uid,
      afterEventId: topic.cursor,
      limit: 50
    })
    if (!events.length) {
      break
    }
    for (const event of events) {
      if (event.id <= topic.cursor) {
        throw new Problem('Item events did not advance.')
      }
      const body = echo(event)
      if (event.id === item.questionEvent && item.status === 'needs_you') {
        await askItem(event)
        replied = true
      } else if (body) {
        const messages = outgoing(
          body,
          await eventFiles(host, event),
          api.channelsFor?.(topic.thread)
        )
        for (const [index, part] of messages.entries()) {
          const message = await api.send(topic.thread, `event:${item.uid}:${event.id}:${index}`, {
            ...part,
            flags: MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications
          })
          state.bind({ ...route, message })
        }
        if (event.actor.kind !== 'owner') {
          replied = true
        }
        if (
          event.kind === 'commented' &&
          event.actor.kind === 'owner' &&
          !text(event.data.requestId).startsWith('discord:msg:')
        ) {
          ownerReply = text(event.data.text)
          const candidate = previous || (question ? String(question) : '')
          if (candidate) {
            await settleAsk(candidate, ownerReply)
          }
        }
      }
      topic.cursor = event.id
      state.save(topic)
    }
  }
  if (replied || item.status !== 'working') {
    await clearReceipts?.(external)
  }
  if (previous && previous !== String(question)) {
    await settleAsk(previous, ownerReply)
    if (state.get(key) === previous) {
      state.set(key, '')
    }
  }
  await finishTopic(state, api, item, topic)
}
