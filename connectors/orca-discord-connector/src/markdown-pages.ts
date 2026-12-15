import { blocks, inline, type Fence } from './markdown-blocks.ts'

const limit = 1960
const highSurrogate = /[\ud800-\udbff]/

function splitFence({ open, close, code }: Fence, heading: string) {
  const capacity = limit - open.length - close.length - 1
  if (capacity < 2) {
    return []
  }
  const parts: string[] = []
  let start = 0
  do {
    const prefix = start === 0 ? heading : ''
    let end = Math.min(code.length, start + capacity - prefix.length)
    if (end < code.length) {
      const line = code.slice(start, end).lastIndexOf('\n')
      if (line !== -1) {
        end = start + line + 1
      } else if (highSurrogate.test(code[end - 1]) || code[end - 1] === '\r') {
        end--
      }
    }
    const slice = code.slice(start, end)
    parts.push(prefix + open + slice + (slice.endsWith('\n') ? '' : '\n') + close)
    start = end
  } while (start < code.length)
  return parts
}

// Mark boundaries inside atomic spans, skipping bold delimiters in code and link destinations.
function protect(prose: string, offset: number, blocked: Uint8Array) {
  const tokens = new RegExp(inline.source + String.raw`|\\\*|\*\*`, 'gi')
  let bold = -1
  for (const match of prose.matchAll(tokens)) {
    const start = offset + match.index
    if (match[0] === '**') {
      if (bold < 0) {
        bold = start
      } else {
        blocked.fill(1, bold + 1, start + 2)
        bold = -1
      }
    } else {
      blocked.fill(1, start + 1, start + match[0].length)
    }
  }
}

function boundary(body: string, blocked: Uint8Array, start: number) {
  const end = Math.min(body.length, start + limit)
  if (end === body.length) {
    return end
  }
  let best = 0,
    rank = 0
  for (let i = end; i > start; i--) {
    if (blocked[i] || highSurrogate.test(body[i - 1])) {
      continue
    }
    const before = body[i - 1]
    if (before === '\n' && (body[i - 2] === '\n' || body.startsWith('### ', i))) {
      return i
    }
    const score =
      before === '\n' ? 4 : /[。！？.!?；;]/.test(before) ? 3 : /\s/.test(before) ? 2 : 1
    if (score > rank) {
      rank = score
      best = i
    }
  }
  return best
}

export function chunks(body: string) {
  const parts: string[] = []
  let pending = ''
  const blocked = new Uint8Array(body.length + 2)
  const flush = () => {
    let start = 0
    while (start < pending.length) {
      const end = boundary(pending, blocked, start)
      if (!end) {
        return false
      }
      const page = pending.slice(start, end)
      if (page.trim()) {
        parts.push(page)
      }
      start = end
    }
    blocked.fill(0, 0, pending.length + 1)
    pending = ''
    return true
  }
  for (const { raw, fence } of blocks(body)) {
    if (!fence) {
      protect(raw, pending.length, blocked)
      pending += raw
      continue
    }
    const { open, close, code } = fence
    const complete = open + code + (code && !code.endsWith('\n') ? '\n' : '') + close
    if (complete.length > limit) {
      const lastHeading = pending.match(/(?:^|\n)(#{1,3} [^\n]+\n+)$/)?.[1] ?? ''
      const heading =
        lastHeading.length + open.length + close.length < limit / 2 &&
        !blocked[pending.length - lastHeading.length]
          ? lastHeading
          : ''
      pending = pending.slice(0, pending.length - heading.length)
      if (!flush()) {
        return []
      }
      const pages = splitFence(fence, heading)
      if (!pages.length) {
        return []
      }
      pending = pages.pop() ?? ''
      blocked.fill(1, 1, pending.length)
      blocked[pending.length] = 0
      for (const page of pages) {
        parts.push(page)
      }
    } else {
      const start = pending.length
      pending += complete
      blocked.fill(1, start + 1, pending.length)
    }
  }
  // An individual link or inline span larger than a message needs the Markdown file fallback.
  return flush() ? parts : []
}
