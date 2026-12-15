import { formatLinks, type GuildChannels } from './format-links.ts'
import { cleanLines, linkText, mapProse } from './markdown-blocks.ts'
import { chunks } from './markdown-pages.ts'
export const quiet: { parse: never[]; repliedUser: false } = { parse: [], repliedUser: false }

export function trustedLink(value: string, cdnOnly = false) {
  try {
    const u = new URL(value)
    return (
      u.protocol === 'https:' &&
      !u.port &&
      !u.username &&
      !u.password &&
      (u.hostname === 'cdn.discordapp.com' ||
        (!cdnOnly &&
          u.hostname === 'discord.com' &&
          /^\/channels\/(?:@me|\d+)\/\d+(?:\/\d+)?\/?$/.test(u.pathname)))
    )
  } catch {
    return false
  }
}

export function clipText(value: string, maxChars: number) {
  if (maxChars <= 0) {
    return ''
  }
  const chars = Array.from(value)
  return chars.length <= maxChars
    ? value
    : maxChars === 1
      ? '…'
      : `${chars.slice(0, maxChars - 1).join('')}…`
}

// Leave code and Markdown links intact; only Discord-generated mention syntax needs neutralizing.
export function safeText(value: string) {
  return (
    value
      // oxlint-disable-next-line eslint/no-control-regex
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
      .replace(
        /```[\s\S]*?(?:```|$)|``[^\n]*?``|`[^`\n]*`|@(everyone|here)\b|<(?=@[!&]?\d+>|t:\d+(?::[A-Za-z])?>)/gi,
        (part) => {
          if (part.startsWith('`')) {
            return part
          }
          return part === '<' ? '<\u200b' : `@\u200b${part.slice(1)}`
        }
      )
  )
}

export function normalizeEmbedText(raw: string, maxChars: number) {
  const lines = safeText(raw ?? '').split('\n')
  const out: string[] = []
  let fenced = false
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced
      out.push(line)
      continue
    }
    const heading = fenced ? null : /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      out.push(`**${heading[1]!.trim()}**`)
      continue
    }
    out.push(line)
  }
  return clipText(
    out
      .join('\n')
      .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n')
      .trim(),
    maxChars
  )
}

export { chunks }

export type FilePart = { name: string; attachment: Buffer }
export function outgoing(
  text: string,
  files: FilePart[] = [],
  channels?: GuildChannels,
  maxParts = 4
) {
  const guild = channels && Array.from(channels)
  const body = mapProse(text, (prose) => linkText(formatLinks(safeText(cleanLines(prose)), guild)))
  const parts = chunks(body)
  if (parts.length > maxParts || (!parts.length && body.trim())) {
    files = [...files, { name: 'reply.md', attachment: Buffer.from(body) }]
    parts.splice(0, parts.length, 'Full reply attached.')
  }
  if (files.length > 10 || files.some((f) => f.attachment.length > 8 * 1024 * 1024)) {
    throw new RangeError('Attachment limit')
  }
  if (!parts.length) {
    parts.push(files.length ? '' : '[empty message]')
  }
  return parts.map((content, index) => ({
    content,
    allowedMentions: quiet,
    ...(index === 0 && files.length ? { files } : {})
  }))
}
