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

// Leave code and Markdown links intact; only Discord-generated mention syntax needs neutralizing.
export function safeText(value: string) {
  return value
    .replaceAll('\x00', '')
    .replaceAll('\x01', '')
    .replaceAll('\x02', '')
    .replace(
      /```[\s\S]*?(?:```|$)|``[^\n]*?``|`[^`\n]*`|@(everyone|here)\b|<(?=@[!&]?\d+>|t:\d+(?::[A-Za-z])?>)/gi,
      (part) => {
        if (part.startsWith('`')) {
          return part
        }
        return part === '<' ? '<\u200b' : `@\u200b${part.slice(1)}`
      }
    )
}

export function chunks(body: string) {
  const limit = 2000
  const parts: string[] = []
  let open = '',
    part = ''
  const flush = () => {
    parts.push(part + (open ? '\n```' : ''))
    part = open ? `${open}\n` : ''
  }
  for (const token of body.match(/```[^`\n]{0,80}(?=\n|$)|```|[^`\n]+\n?|\n|`/g) ?? []) {
    const fence = token.startsWith('```')
    const next = fence ? (open ? '' : token) : open
    const reserve = next ? 4 : 0
    if (
      part.length + token.length + reserve > limit &&
      part.length > (open ? open.length + 1 : 0)
    ) {
      flush()
    }
    let tail = token
    while (part.length + tail.length + reserve > limit) {
      let cut = limit - part.length - reserve
      if (/[\uD800-\uDBFF]/.test(tail[cut - 1])) {
        cut--
      }
      part += tail.slice(0, cut)
      tail = tail.slice(cut)
      flush()
    }
    part += tail
    open = next
  }
  if (part) {
    flush()
  }
  return parts
}

export type FilePart = { name: string; attachment: Buffer }
export function outgoing(text: string, files: FilePart[] = []) {
  const body = safeText(text)
  const parts = chunks(body)
  if (parts.length > 4) {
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
