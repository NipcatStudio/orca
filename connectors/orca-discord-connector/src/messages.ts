import { describe, type Attachment, type Media } from './media.ts'
import { safeText } from './markdown.ts'

type List<T> = { values(): IterableIterator<T> }
export type Entry = {
  id: string | null
  content?: string | null
  createdTimestamp?: number
  author?: { displayName?: string; username?: string } | null
  member?: { displayName?: string } | null
  attachments?: List<Attachment>
  stickers?: List<{ name: string }>
  embeds?: readonly unknown[]
  components?: readonly unknown[]
  messageSnapshots?: List<Entry> | null
  reference?: { messageId?: string | null; type?: number } | null
}
const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)
export const record = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {})
export const text = (v: unknown) => (typeof v === 'string' ? v : '')
const label = (v: Entry) =>
  v.member?.displayName || v.author?.displayName || v.author?.username || 'Unknown'
export function embedText(raw: unknown, content = '') {
  const e = record(raw)
  const fields = Array.isArray(e.fields)
    ? e.fields.slice(0, 100).flatMap((field) => {
        const { name, value } = record(field)
        return text(name) && text(value) ? [`${text(name)}: ${text(value)}`] : []
      })
    : []
  const link = text(e.url)
  return [
    text(record(e.author).name),
    text(e.title),
    /^https?:\/\//.test(link) && !content.includes(link) ? link : '',
    text(e.description),
    ...fields,
    text(record(e.footer).text)
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 12000)
}
const TEXT_DISPLAY = 10
// V2 cards carry no content or embeds; their text lives in nested TextDisplay components.
export function componentsText(raw: unknown, depth = 0): string[] {
  if (!Array.isArray(raw) || depth > 4) {
    return []
  }
  return raw.slice(0, 40).flatMap((item) => {
    const node = (item ?? {}) as { type?: unknown; content?: unknown; components?: unknown }
    const own = node.type === TEXT_DISPLAY && text(node.content) ? [text(node.content)] : []
    const accessory = (item as { accessory?: unknown } | null)?.accessory
    return [
      ...own,
      ...componentsText(node.components, depth + 1),
      ...componentsText(accessory ? [accessory] : [], depth + 1)
    ]
  })
}
function body(msg: Entry, parent: string, media: Media[], budget: number) {
  const parts = [msg.content ?? '']
  for (const embed of msg.embeds?.slice(0, 10) ?? []) {
    const summary = embedText(embed, parts[0])
    if (summary && !parts[0].includes(summary)) {
      parts.push(summary)
    }
  }
  const cards = componentsText(msg.components).join('\n').slice(0, 12000)
  if (cards) {
    parts.push(cards)
  }
  for (const a of msg.attachments?.values() ?? []) {
    if (a.type === 'sticker') {
      parts.push(`[sticker: ${a.name ?? 'unknown'}]`)
      continue
    }
    const file = describe(a, msg.id ?? parent, parent)
    const marker = file.mimeType.startsWith('image/') ? '[image]' : `[file: ${file.name}]`
    if (file.reason) {
      parts.push(`${marker} (${file.reason})`)
    } else if (media.length >= budget) {
      parts.push(`${marker} discord:msg:${parent}/${file.messageId}/${a.id}`)
    } else {
      parts.push(marker)
      media.push(file)
    }
  }
  for (const sticker of msg.stickers?.values() ?? []) {
    parts.push(`[sticker: ${sticker.name}]`)
  }
  return parts.filter(Boolean).join('\n') || '[empty message]'
}
function flatten(parent: string, messages: List<Entry>) {
  const queue = [...messages.values()].toReversed()
  const seen = new Set([parent])
  const rows: Entry[] = []
  while (queue.length && rows.length < 400) {
    const next = queue.pop()!
    if (next.id && seen.has(next.id)) {
      continue
    }
    if (next.id) {
      seen.add(next.id)
    }
    rows.push(next)
    const children = [...(next.messageSnapshots?.values() ?? [])]
    queue.push(...children.toReversed())
  }
  return { rows, more: queue.length > 0 }
}
export function locate(msg: Entry, fileId: string, childId?: string) {
  if (!msg.id) {
    return null
  }
  const { rows } = flatten(msg.id, msg.messageSnapshots ?? [])
  for (const row of [msg, ...rows]) {
    if (childId && childId !== row.id) {
      continue
    }
    for (const file of row.attachments?.values() ?? []) {
      if (file.id === fileId && file.type !== 'sticker') {
        return describe(file, row.id ?? msg.id, msg.id)
      }
    }
  }
  return null
}
export type Page = { offset?: number; limit?: number; chars?: number; zone?: string }
export async function forwards(parent: string, load: () => Promise<List<Entry>>, page: Page = {}) {
  try {
    const { rows, more } = flatten(parent, await load())
    if (!rows.length) {
      return null
    }
    const media: Media[] = []
    const clock = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: page.zone,
      hourCycle: 'h23'
    })
    const limit = Math.min(100, Math.max(1, page.limit ?? 100))
    const max = Math.min(30000, page.chars ?? 30000)
    let out = `Forward (${rows.length}${more ? '+' : ''}) · ${clock.resolvedOptions().timeZone}`
    const offset = Math.max(0, page.offset ?? 0)
    let i = offset
    for (; i < rows.length && i < offset + limit; i++) {
      const row = rows[i]
      const before = media.length
      const line = safeText(
        `\n${label(row)} ${row.createdTimestamp != null ? clock.format(row.createdTimestamp) : '--:--'}: ${body(row, parent, media, 5)}`
      )
      if (out.length + line.length > max - 80) {
        if (i === offset) {
          out += `${line.slice(0, Math.max(0, max - out.length - 80))}… [truncated]`
          i++
        } else {
          media.length = before
        }
        break
      }
      out += line
    }
    if (i < rows.length) {
      out += `\n剩余 ${rows.length - i}${more ? '+' : ''} 条 · continue offset=${i}`
    }
    if (i >= rows.length && more) {
      out += '\n[truncated at traversal limit]'
    }
    return { text: out.slice(0, max), media, next: i < rows.length ? i : null }
  } catch {
    return null
  }
}
export async function parseMessage(
  msg: Entry,
  fetchReference?: (id: string) => Promise<Entry>,
  page: Page = {},
  content = msg.content
) {
  const media: Media[] = []
  const quoteMedia: Media[] = []
  const parts: string[] = []
  let row = msg
  const seen = new Set([row.id])
  let replyTo: string | undefined
  while (
    row.reference?.messageId &&
    row.reference.type !== 1 &&
    !row.messageSnapshots?.values().next().value &&
    seen.size < 10
  ) {
    const id = row.reference.messageId
    if (seen.has(id)) {
      break
    }
    seen.add(id)
    try {
      if (!fetchReference) {
        throw new Error('Unavailable')
      }
      row = await fetchReference(id)
      const direct = replyTo === undefined
      replyTo ??= id
      const quote = body(row, row.id ?? id, direct ? quoteMedia : [], direct ? 4 : 0)
      const first = quote.split('\n')[0].slice(0, 500)
      const quotedImage = direct && quote.includes('[image]') && !first.includes('[image]')
      parts.push(
        safeText(
          `> ${label(row)}: ${first}${first.length < quote.length ? '…' : ''}${quotedImage ? ' [image]' : ''}`
        )
      )
    } catch {
      parts.push('> 引用消息不可用')
      break
    }
  }
  const own = body(
    {
      id: msg.id,
      content,
      attachments: msg.attachments,
      embeds: msg.embeds,
      components: msg.components,
      stickers: msg.stickers
    },
    msg.id ?? 'snapshot',
    media,
    10
  )
  media.push(...quoteMedia.slice(0, Math.max(0, 10 - media.length)))
  const hasForward = msg.reference?.type === 1 || msg.messageSnapshots?.values().next().value
  if (!hasForward || own !== '[empty message]') {
    parts.push(safeText(own))
  }
  let next: number | null = null
  if (hasForward) {
    const pageResult = await forwards(
      msg.id ?? 'snapshot',
      async () => msg.messageSnapshots ?? [],
      page
    )
    parts.push(pageResult?.text ?? '[转发内容不可读]')
    media.push(...(pageResult?.media ?? []))
    next = pageResult?.next ?? null
  }
  return { text: parts.join('\n').trim() || '[empty message]', media, replyTo, next }
}
