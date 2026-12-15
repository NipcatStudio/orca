import { MessageFlags } from 'discord.js'
import type { Host, ItemEvent } from './config.ts'
import { chunks, outgoing, quiet, safeText, type FilePart } from './markdown.ts'
import { filename, MAX_BYTES } from './media.ts'
import { inline, localLabel, mapProse } from './markdown-blocks.ts'
import { record, text } from './messages.ts'
import type { Route, State } from './state.ts'
import { missingTopic, type Forum } from './topic-binding.ts'

const store = /[\\/]agent-session-attachments[\\/]/i
const absolute = /^(?:[a-z]:[\\/]|\/|\\\\)/i
// Orca emits @path or quoted @ references. Markdown and pasted store paths occur in older comments.
const reference = new RegExp(
  inline.source +
    String.raw`|@"([^"\n]+)"|@'([^'\n]+)'|@((?:[a-z]:[\\/]|\/|\\\\)[^\s\x60<>]+)|(?<![\w:/])((?:[a-z]:[\\/]|\/|\\\\)[^\s\x60<>]{0,4096}?agent-session-attachments[\\/][^\s\x60<>]+)`,
  'gi'
)

function localPath(raw: string) {
  if (!/^file:\/\//i.test(raw)) {
    return raw
  }
  const path = raw.replace(/^file:\/\/\/?(?=[a-z]:)/i, '').replace(/^file:\/\//i, '')
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

export function commentText(body: string, paths?: Set<string>) {
  return mapProse(body, (value) =>
    value.replace(reference, (match, label, link, double, single, plain, bare) => {
      const raw: string = (link ?? double ?? single ?? plain ?? bare ?? match)
        .trim()
        .replace(/^<|>$/g, '')
      const file = /^file:\/\//i.test(raw)
      if (!file && !absolute.test(raw)) {
        return match
      }
      const suffix =
        link === undefined && !double && !single ? (raw.match(/[.,!;，。；)）]+$/)?.[0] ?? '') : ''
      const url = raw.slice(0, raw.length - suffix.length)
      const path = localPath(url)
      if (absolute.test(path) && store.test(path)) {
        paths?.add(path)
      } else if (!file && (link || bare)) {
        return match
      }
      return (file ? localLabel(label ?? '', url) : filename(path)) + suffix
    })
  )
}

export function commentOf(event: ItemEvent) {
  const paths = new Set<string>()
  const { images, files, attachments, imagePaths } = event.data
  for (const field of [images, files, attachments, imagePaths]) {
    if (!Array.isArray(field)) {
      continue
    }
    for (const entry of field) {
      const path = text(entry) || text(record(entry).path)
      if (path) {
        paths.add(path)
      }
    }
  }
  const body = commentText(text(event.data.text), paths)
  return { body, paths }
}

export async function fileFromHost(host: Host, path: string) {
  const file = await host.call('channel.attachments.read', { path })
  if (Buffer.byteLength(file.bytes, 'base64') > MAX_BYTES) {
    throw new RangeError('Attachment limit')
  }
  return { name: filename(file.name), attachment: Buffer.from(file.bytes, 'base64') }
}

async function* batches(host: Host, paths: Set<string>, notes: string[]) {
  let files: FilePart[] = []
  let size = 0
  for (const path of paths) {
    let file: FilePart
    try {
      file = await fileFromHost(host, path)
    } catch (error) {
      notes.push(
        filename(path) + (error instanceof RangeError ? ' (over 8 MiB)' : ' (unavailable)')
      )
      continue
    }
    // Leave multipart headroom below Discord’s request limit.
    if (files.length === 10 || size + file.attachment.length > 24 * 1024 * 1024) {
      yield files
      files = []
      size = 0
    }
    files.push(file)
    size += file.attachment.length
  }
  if (files.length) {
    yield files
  }
}

export async function sendComment(
  state: State,
  api: Forum,
  host: Host,
  route: Route,
  key: string,
  body: string,
  paths: Set<string>
) {
  const silent = MessageFlags.SuppressNotifications
  const textFlags = silent | MessageFlags.SuppressEmbeds
  const post = async (id: string, content: string, files?: FilePart[]) => {
    const message = await api.send(route.channel, id, {
      content,
      allowedMentions: quiet,
      flags: files?.length ? silent : textFlags,
      ...(files?.length ? { files } : {})
    })
    state.bind({ ...route, message })
  }
  const parts = body ? outgoing(body, [], api.channelsFor?.(route.channel), Infinity) : []
  const notes: string[] = []
  let batchIndex = 0
  let firstTextSent = false
  for await (const files of batches(host, paths, notes)) {
    const content = batchIndex === 0 && !parts[0]?.files ? (parts[0]?.content ?? '') : ''
    const id = content ? `${key}:0` : `${key}:files:${batchIndex}`
    firstTextSent ||= !!content
    batchIndex++
    try {
      await post(id, content, files)
    } catch (error) {
      if (missingTopic(error)) {
        throw error
      }
      if (content) {
        await post(id, content)
      }
      notes.push(...files.map((file) => `${file.name} (upload failed)`))
    }
  }
  for (const [index, part] of parts.entries()) {
    if (firstTextSent && index === 0) {
      continue
    }
    const id = `${key}:${index}`
    try {
      await post(id, part.content, part.files)
    } catch (error) {
      if (!part.files || missingTopic(error)) {
        throw error
      }
      // A generated reply.md contains the entire long comment.
      const source = part.files[0].attachment.toString().replace(/`(?=``)/g, '`\u200b')
      for (const [i, chunk] of chunks(`\`\`\`md\n${source}\n\`\`\``).entries()) {
        await post(`${id}:text:${i}`, chunk)
      }
    }
  }
  if (notes.length) {
    for (const [i, chunk] of chunks(safeText(`Attachments: ${notes.join(', ')}`)).entries()) {
      await post(`${key}:note:${i}`, chunk)
    }
  }
}
