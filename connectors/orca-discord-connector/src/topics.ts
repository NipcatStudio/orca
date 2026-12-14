import { MessageFlags } from 'discord.js'
import { laneNameOf, source, Problem, type Host, type Item, type ItemEvent } from './config.ts'
import { ask, optionsOf, groupFor, orcaConfirmedEdit, type AskQuestion } from './buttons.ts'
import { previewOf, type Discord, type Root } from './discord.ts'
import { filename, hash } from './media.ts'
import { clipText, normalizeEmbedText, outgoing, safeText, type FilePart } from './markdown.ts'
import { record, text } from './messages.ts'
import type { State, Topic } from './state.ts'

type Forum = Pick<Discord, 'create' | 'update' | 'archive' | 'send' | 'edit' | 'react'>
const STATUS_CARD: Record<string, { label: string; color: number }> = {
  planned: { label: '⚪ ◌ 计划中', color: 0x71717a },
  in_progress: { label: '🟡 ◑ 进行中', color: 0xeab308 },
  needs_you: { label: '🟠 ● 待你决定', color: 0xf97316 },
  waiting: { label: '⏳ ◒ 等待中', color: 0x71717a },
  done: { label: '✅ 已完成', color: 0x22c55e },
  canceled: { label: '🚫 ⊘ 已取消', color: 0x52525b }
}
export function echo(event: ItemEvent) {
  if (event.kind !== 'commented' || text(event.data.requestId).startsWith('discord:msg:')) {
    return null
  }
  const body = text(event.data.text)
  return event.actor.kind === 'owner' ? `🧑 **主人在 Orca 回复**\n${body}` : body
}
export function overview(item: Item, lane?: string | readonly Record<string, unknown>[] | null) {
  const status = item.status === 'working' ? 'in_progress' : item.status
  const card = STATUS_CARD[status] ?? { label: status, color: 0x64748b }
  const laneName = laneNameOf(item, lane)
  const title = `#${item.number} ${item.title}`
  const waitReason = text(record(item).waitReason).trim()
  const preview = previewOf(item, status, card.label, waitReason)
  const fields: { name: string; value: string; inline?: boolean }[] = [
    { name: '状态', value: card.label, inline: true }
  ]
  if (laneName) {
    fields.push({ name: '所属专线', value: clipText(safeText(laneName), 1024), inline: true })
  }
  if (status === 'waiting' && waitReason) {
    fields.push({
      name: '当前等待',
      value: clipText(safeText(waitReason), 1024),
      inline: false
    })
  }
  if (item.doneMeans) {
    fields.push({
      name: '验收标准',
      value: normalizeEmbedText(item.doneMeans, 1024),
      inline: false
    })
  }
  const root: Root = {
    title: clipText(safeText(title), 256),
    description: normalizeEmbedText(item.description || '暂无详细说明', 2400),
    color: card.color,
    fields,
    footer: { text: `Orca Item #${item.number} · ${card.label}` },
    ...(laneName ? { name: clipText(safeText(`[${laneName}] ${title}`), 100) } : {})
  }
  return {
    root,
    status,
    preview,
    digest: hash(JSON.stringify({ root, preview })),
    closed: Number(status === 'done' || status === 'canceled')
  }
}
export async function syncRoot(
  state: State,
  api: Forum,
  item: Item,
  account: string,
  lane?: string | readonly Record<string, unknown>[] | null
) {
  const { root, status, preview, digest, closed } = overview(item, lane)
  let topic = state.topic(item.uid)
  if (!topic) {
    if (closed) {
      return null
    }
    const thread = await api.create(root, status, preview)
    topic = { thread, root: thread, uid: item.uid, cursor: 0, closed: 0, digest }
    state.save(topic)
    state.accept(thread, thread)
    state.bind({ channel: thread, external: `${account}:${thread}`, message: thread, thread: 1 })
  } else if (topic.digest !== digest) {
    const reopened = topic.closed === 1 && !closed
    topic.root = await api.update(topic.thread, topic.root, root, status, preview)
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
export async function finishTopic(state: State, api: Forum, item: Item, topic: Topic) {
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
  item: Item
) {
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
    await api.edit(topic.thread, message, orcaConfirmedEdit(prompt, reply))
    state.claim(group, 'orca')
  }
  const askItem = async (event: ItemEvent) => {
    const askData = record(event.data.ask)
    const questions: AskQuestion[] = Array.isArray(askData.questions)
      ? askData.questions.map((raw) => {
          const question = record(raw)
          const recommended = typeof question.recommended === 'number' ? question.recommended : -1
          return {
            prompt: text(question.prompt),
            multi: question.multi === true,
            options: optionsOf(question.options).map((option, index) => ({
              ...option,
              recommended: option.recommended === true || recommended === index
            }))
          }
        })
      : []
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
      } else if (body) {
        const messages = outgoing(body, await eventFiles(host, event))
        for (const [index, part] of messages.entries()) {
          const message = await api.send(topic.thread, `event:${item.uid}:${event.id}:${index}`, {
            ...part,
            flags: MessageFlags.SuppressEmbeds
          })
          state.bind({ ...route, message })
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
  if (previous && previous !== String(question)) {
    await settleAsk(previous, ownerReply)
    if (state.get(key) === previous) {
      state.set(key, '')
    }
  }
  await finishTopic(state, api, item, topic)
}
