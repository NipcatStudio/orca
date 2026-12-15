import { formatLinks } from './format-links.ts'
import { randomUUID } from 'node:crypto'
import { source, Problem, ref } from './config.ts'
import { locate, parseMessage, record, text } from './messages.ts'
import { outgoing, safeText, type FilePart } from './markdown.ts'
import { filename } from './media.ts'
import { fileFromHost } from './comment-files.ts'
import type { Inbox } from './inbox.ts'
import type { Route } from './state.ts'
export type Params = Record<string, unknown>
export const externalOf = (p: Params) => text(record(p.conversation).externalId)
function upload(value: unknown) {
  const f = record(value)
  const bytes = f.bytes
  if (bytes instanceof Uint8Array || typeof bytes === 'string') {
    return {
      name: filename(text(f.name)),
      attachment: typeof bytes === 'string' ? Buffer.from(bytes, 'base64') : Buffer.from(bytes)
    }
  }
  if (Array.isArray(bytes) && bytes.every((v) => Number.isInteger(v) && v >= 0 && v < 256)) {
    return { name: filename(text(f.name)), attachment: Buffer.from(bytes) }
  }
  throw new Problem('Invalid attachment.')
}
function embed(value: unknown) {
  if (!value) {
    return undefined
  }
  const card = record(value)
  const body = record(card.payload)
  if (![source, 'discord-embed'].includes(text(card.format)) || !text(body.description)) {
    throw new Problem('Use a native card with a description.')
  }
  return [
    {
      title: safeText(text(body.title)).slice(0, 256) || undefined,
      description: safeText(text(body.description)).slice(0, 4096)
    }
  ]
}
async function post(
  inbox: Inbox,
  route: Route,
  id: string,
  body: string,
  files: FilePart[],
  card: unknown,
  reply?: string
) {
  const { api } = inbox
  const parts = outgoing(body, files, api.channelsFor(route.channel))
  const embeds = embed(card)
  let message = ''
  for (const [i, part] of parts.entries()) {
    message = await api.send(route.channel, `post:${id}:${i}`, {
      ...part,
      ...(i === 0 ? { embeds } : {}),
      ...(reply && i === 0 ? { reply: { messageReference: reply, failIfNotExists: false } } : {})
    })
    api.state.bind({ ...route, message })
  }
  return message
}
export async function sendReply(inbox: Inbox, p: Params) {
  const { api } = inbox
  const external = externalOf(p)
  const route = api.state.route(external)
  if (!route || !text(p.replyId) || (p.account && p.account !== inbox.account)) {
    throw new Problem('Unknown conversation or account.')
  }
  if (p.proactive && !api.config.allowWrites) {
    throw new Problem('Proactive writes are off.')
  }
  if (await inbox.muted(external)) {
    if (!p.proactive) {
      await inbox.clear(external)
    }
    return { ok: true, status: 'gone' }
  }
  const files = Array.isArray(p.files) ? p.files.map(upload) : []
  const target = api.state.lookup(
    text(p.answerDeliveryId) || (p.proactive ? '' : (api.state.waking(external) ?? ''))
  )
  const messageId = await post(
    inbox,
    route,
    text(p.replyId),
    text(p.text),
    files,
    p.nativeCard,
    target?.external === external
      ? (api.state.get(`reply:${target.message}`) ?? target.message)
      : undefined
  )
  if (!p.proactive) {
    await inbox.clear(external)
  }
  try {
    await api.progress?.clear(external)
  } catch {
    // The reply is already posted; a stale progress placeholder never fails it.
  }
  return { ok: true, status: 'posted', messageId }
}
export function routeFor(inbox: Inbox, p: Params) {
  const r = inbox.api.state.lookup(text(p.ref))
  if (!r || (externalOf(p) && r.external !== externalOf(p))) {
    throw new Problem('Use a known message in this conversation.')
  }
  return r
}
export async function react(inbox: Inbox, p: Params) {
  const r = routeFor(inbox, p)
  if (!text(p.emoji) || (await inbox.muted(r.external))) {
    throw new Problem('Reaction not allowed.')
  }
  await inbox.api.react(r.channel, r.message, text(p.emoji), p.remove === true)
  return { ok: true }
}
export async function image(inbox: Inbox, p: Params) {
  const r = routeFor(inbox, p)
  const msg = await (await inbox.api.channel(r.channel)).messages.fetch(r.message)
  const file = locate(msg, text(p.fileId))
  return file?.mimeType.startsWith('image/') ? inbox.bytes(file) : null
}
export async function act(inbox: Inbox, p: Params, status: unknown) {
  const { api, host } = inbox
  const args = record(p.args)
  const op = text(p.verb)
  if (op === 'status' || op === 'capabilities') {
    return { status }
  }
  if (op === 'doctor' || op === 'check') {
    const forum = await api.forum()
    return {
      status,
      forum: forum.id,
      tags: forum.availableTags.map((t) => t.name),
      gateway: api.client.isReady()
    }
  }
  if (p.turnFor === 'someone_else') {
    throw new Problem('Only the owner may use this channel.')
  }
  if (op === 'threads' || op === 'find') {
    return {
      threads: api.state
        .topics()
        .slice(-100)
        .map((t) => ({ item: t.uid, ref: ref(t.root), archived: !!t.closed }))
    }
  }
  const [parent, child, fileId] = text(p.ref).split('/')
  const r = routeFor(inbox, { ...p, ref: parent })
  if (op === 'read') {
    const c = await api.channel(r.channel)
    const page = /^offset=(\d+)$/.exec(text(args.text))
    if (fileId || page) {
      const msg = await c.messages.fetch(r.message)
      if (fileId) {
        const file = locate(msg, fileId, child)
        if (!file || file.reason) {
          throw new Problem('Unavailable attachment.')
        }
        return inbox.media([file])
      }
      const parsed = await parseMessage(msg, (id) => c.messages.fetch(id), {
        offset: Number(page?.[1])
      })
      return { text: parsed.text, next: parsed.next }
    }
    const list = await c.messages.fetch({
      limit: Math.min(100, Number(args.limit) || 20),
      before: text(args.before) || undefined
    })
    const messages = []
    for (const m of list.values()) {
      const parsed = await parseMessage(m, (id) => c.messages.fetch(id), {
        offset: Number(args.offset) || 0
      })
      messages.push({ ref: ref(m.id), text: parsed.text, next: parsed.next })
      if (!api.state.lookup(ref(m.id))) {
        api.state.bind({ ...r, message: m.id })
      }
    }
    return { messages }
  }
  if (!api.config.allowWrites || p.turnFor !== 'owner' || (await inbox.muted(r.external))) {
    throw new Problem('Requires an owner turn, an unmuted thread and enabled writes.')
  }
  if (op === 'react') {
    return react(inbox, { ...args, ref: p.ref, conversation: p.conversation })
  }
  if (op === 'topic-archive' || (op === 'edit' && args.text === 'archive')) {
    if (!api.state.bound(r.channel)) {
      throw new Problem('Not an Item topic.')
    }
    await api.archive(r.channel)
    return { archived: true }
  }
  const body = text(args.text)
  if (op === 'topic-update' || op === 'edit') {
    const content = formatLinks(safeText(body), api.channelsFor(r.channel))
    if (!content || content.length > 2000) {
      throw new Problem('Expected a message of at most 2000 characters.')
    }
    await api.edit(r.channel, r.message, { content })
    return { updated: true }
  }
  if (!['post', 'reply', 'send', 'attach'].includes(op)) {
    throw new Problem('Unsupported operation.')
  }
  const attach = op === 'attach'
  const files = attach ? [await fileFromHost(host, body)] : []
  if (!body && !args.nativeCard) {
    throw new Problem('Missing message.')
  }
  const message = await post(
    inbox,
    r,
    text(args.postId) || randomUUID(),
    attach ? '' : body,
    files,
    args.nativeCard,
    op === 'send' || (op === 'post' && child !== 'reply') ? undefined : r.message
  )
  return { ref: ref(message) }
}
