type Channel = { id: string; name: string; isThread(): boolean }
export type GuildChannels = Iterable<Channel>

function channelNames(channels?: GuildChannels) {
  const names = new Map<string, string | null>()
  for (const c of channels ?? []) {
    if (c.isThread() || !c.name || /^\d+$/.test(c.name) || !/^\d{17,20}$/.test(c.id)) {
      continue
    }
    names.set(c.name, names.has(c.name) ? null : c.id)
  }
  return names
}

const native = /^<(?:[#@]\d{17,20}|@[!&]\d{17,20}|t:\d+(?::[tTdDfFR])?)>$/
const token =
  /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|``[^\n]*?``|`[^`\n]*`|(?:[a-zA-Z][a-zA-Z0-9+.-]{0,30}:\/\/|www\.)[^\s<>`]+|\]\([^\n)]*\)|<#[0-9]+>|(?<![\w#<\\/])#/gu

// Run after safeText and before splitting messages. Only exact inline tokens opt into rendering.
export function formatLinks(body: string, channels?: GuildChannels) {
  if (!body.includes('#') && !body.includes('`<')) {
    return body
  }
  const names = channelNames(channels)
  const ordered = [...names.keys()].sort((a, b) => b.length - a.length)
  let out = '',
    cursor = 0
  for (const match of body.matchAll(token)) {
    const start = match.index
    if (start < cursor) {
      continue
    }
    const part = match[0]
    if (part === '#') {
      const name = ordered.find((n) => body.startsWith(n, start + 1))
      if (!name || /^[\p{L}\p{N}\p{M}_-]/u.test(body.slice(start + 1 + name.length))) {
        continue
      }
      const id = names.get(name)
      if (!id) {
        continue
      }
      out += `${body.slice(cursor, start)}<#${id}>`
      cursor = start + 1 + name.length
    } else if (part.startsWith('`') && !part.startsWith('``')) {
      const inner = part.slice(1, -1)
      const id = inner.startsWith('#') ? names.get(inner.slice(1)) : null
      if (!id && !native.test(inner)) {
        continue
      }
      out += body.slice(cursor, start) + (id ? `<#${id}>` : inner)
      cursor = start + part.length
    }
  }
  return out + body.slice(cursor)
}
