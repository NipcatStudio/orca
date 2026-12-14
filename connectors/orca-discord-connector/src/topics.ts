import { source, Problem, type Host, type Item, type ItemEvent } from './config.ts'
import { ask, optionsOf, groupFor } from './buttons.ts'
import type { Discord } from './discord.ts'
import { filename, hash } from './media.ts'
import { outgoing, safeText, type FilePart } from './markdown.ts'
import { record, text } from './messages.ts'
import type { State, Topic } from './state.ts'

type Forum = Pick<Discord, 'create' | 'update' | 'archive' | 'send' | 'edit' | 'react'>
export function echo(event: ItemEvent) {
  if (event.kind !== 'commented' || text(event.data.requestId).startsWith('discord:msg:')) {
    return null
  }
  return `${event.actor.kind === 'owner' ? 'Owner · Orca' : 'Bot'}: ${text(event.data.text)}`
}
export function overview(item: Item) {
  const status = item.status === 'working' ? 'in_progress' : item.status
  const root = {
    title: safeText(`#${item.number} ${item.title}`).slice(0, 256),
    description: safeText(
      [item.description, item.doneMeans].filter(Boolean).join('\n') || status
    ).slice(0, 4000),
    footer: { text: status }
  }
  return {
    root,
    status,
    digest: hash(JSON.stringify(root)),
    closed: Number(status === 'done' || status === 'canceled')
  }
}
export async function syncRoot(state: State, api: Forum, item: Item, account: string) {
  const { root, status, digest, closed } = overview(item)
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
  const topic = await syncRoot(state, api, item, account)
  if (!topic) {
    return
  }
  const external = `${account}:${topic.thread}`
  const route = { external, channel: topic.thread, message: topic.root, thread: 1 }
  const question = item.status === 'needs_you' ? item.questionEvent : null
  const key = `question:${item.uid}`
  const previous = state.get(key)
  if (previous && previous !== String(question)) {
    const group = groupFor(external, { uid: item.uid, question: previous })
    const message = state.sent(`ask:${group}`)
    if (message && !state.decided(group)) {
      await api.edit(topic.thread, message, { content: 'Answered in Orca.', components: [] })
      state.claim(group, 'orca')
    }
    state.set(key, '')
  }
  const askItem = async (event: ItemEvent) => {
    const questions = record(event.data.ask).questions
    const decision = Array.isArray(questions) && questions.length === 1 ? record(questions[0]) : {}
    const options = decision.multi ? [] : optionsOf(decision.options)
    await ask(
      state,
      api,
      owners,
      route,
      { uid: item.uid, question: String(event.id) },
      text(event.data.text) || item.title,
      options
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
          const message = await api.send(
            topic.thread,
            `event:${item.uid}:${event.id}:${index}`,
            part
          )
          state.bind({ ...route, message })
        }
      }
      topic.cursor = event.id
      state.save(topic)
    }
  }
  await finishTopic(state, api, item, topic)
}
