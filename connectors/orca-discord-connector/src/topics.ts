import { commentOf, commentText, sendComment } from './comment-files.ts'
import { laneNameOf, Problem, type Host, type Item, type ItemEvent } from './config.ts'
import { ask, askPrompt, groupFor, orcaArchiveEdit, questionsOf } from './buttons.ts'
import { syncBinding, missingTopic, type Forum } from './topic-binding.ts'
import { hash } from './media.ts'
import { clipText, safeText } from './markdown.ts'
import { cleanLines, mapProse } from './markdown-blocks.ts'
import { record, text } from './messages.ts'
import { rootContent, type Root } from './root.ts'
import type { State, Topic } from './state.ts'

export function echo(event: ItemEvent, body = commentText(text(event.data.text))) {
  if (event.kind !== 'commented' || text(event.data.requestId).startsWith('discord:msg:')) {
    return null
  }
  if (event.actor.kind !== 'owner') {
    return body
  }
  const quoted = mapProse(body, (prose) =>
    cleanLines(prose)
      .replace(/^.+$/gm, (line) => `> ${line}`)
      .replace(/(?<=\n)(?=\n)/g, '>')
  )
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
  api: Pick<Forum, 'create' | 'update' | 'react' | 'config'>,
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
    topic = {
      thread,
      root: thread,
      uid: item.uid,
      forumId: api.config?.forumId,
      cursor: 0,
      closed: 0,
      digest
    }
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
      } catch (e) {
        if (missingTopic(e)) {
          throw e
        }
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
      } catch (e) {
        if (missingTopic(e)) {
          throw e
        }
      }
    }
    await api.archive(topic.thread)
    topic.closed = 1
    state.save(topic)
  }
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
  clearReceipts?: (external: string) => Promise<void>,
  knownLaneName?: string
) {
  let synced = false
  await syncBinding(state, api, host, account, item, async () => {
    const laneName = knownLaneName ?? (await laneNameFor(host, item))
    const topic = await syncRoot(state, api, item, account, laneName)
    if (topic) {
      await syncEvents(state, api, host, account, owners, item, topic, clearReceipts)
      synced = true
    }
  })
  return synced
}

async function syncEvents(
  state: State,
  api: Forum,
  host: Host,
  account: string,
  owners: string[],
  item: Item,
  topic: Topic,
  clearReceipts?: (external: string) => Promise<void>
) {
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
    const questions = questionsOf(askData.questions).map((q) => ({
      ...q,
      prompt: commentText(q.prompt),
      options: q.options.map((o) => ({
        ...o,
        label: commentText(o.label),
        ...(o.detail ? { detail: commentText(o.detail) } : {})
      }))
    }))
    const fallback = commentText(text(event.data.text)) || item.title
    const single = questions.length === 1 ? questions[0] : undefined
    const options = single?.options ?? []
    const context = questions.length ? commentText(text(askData.context)) : fallback
    const prompt = askPrompt(questions, fallback, context, commentText(item.title))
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
        context,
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
      const { body: clean, paths } = commentOf(event)
      const body = echo(event, clean)
      const eventKey = `event:${item.uid}:${event.id}`
      if (event.id === item.questionEvent && item.status === 'needs_you') {
        await askItem(event)
        if (body !== null && paths.size) {
          await sendComment(state, api, host, route, eventKey, '', paths)
        }
        replied = true
      } else if (body !== null && (body || paths.size)) {
        await sendComment(state, api, host, route, eventKey, body, paths)
        if (event.actor.kind !== 'owner') {
          replied = true
        }
        if (
          event.kind === 'commented' &&
          event.actor.kind === 'owner' &&
          !text(event.data.requestId).startsWith('discord:msg:')
        ) {
          ownerReply = clean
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
