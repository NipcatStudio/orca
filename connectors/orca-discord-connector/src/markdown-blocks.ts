export type Fence = { open: string; close: string; code: string }
type Block = { raw: string; fence?: Fence }

export function* blocks(body: string): Generator<Block> {
  const opening = /^((?:[ \t]*>)*[ \t]*)(`{3,}(?!`)(?=[^`\r\n]*\r?$)|~{3,})[^\r\n]*(?:\r?\n|$)/gm
  let cursor = 0
  for (let match = opening.exec(body); match; match = opening.exec(body)) {
    if (match.index > cursor) {
      yield { raw: body.slice(cursor, match.index) }
    }
    const marker = match[2]
    const end = /^(?:[ \t]*>)*[ \t]*(`{3,}|~{3,})[ \t]*(?=\r?$)/gm
    end.lastIndex = opening.lastIndex
    let found = end.exec(body)
    while (found && !found[1].startsWith(marker)) {
      found = end.exec(body)
    }
    const close = found?.[0] ?? match[1] + marker
    const code = body.slice(opening.lastIndex, found?.index ?? body.length)
    const open = match[0].endsWith('\n') ? match[0] : `${match[0]}\n`
    cursor = found ? end.lastIndex : body.length
    yield { raw: body.slice(match.index, cursor), fence: { open, close, code } }
    if (!found) {
      return
    }
    opening.lastIndex = cursor
  }
  if (cursor < body.length) {
    yield { raw: body.slice(cursor) }
  }
}

export function mapProse(body: string, render: (value: string) => string) {
  return Array.from(blocks(body), (block) => (block.fence ? block.raw : render(block.raw))).join('')
}

// Consume a complete destination, including escaped or parenthesized URL segments.
export const inline =
  /`{3}[^\n]*?`{3}|``[^\n]*?``|`[^`\n]*`|!?\[((?:\\.|[^\]\\\n]){0,2000})\]\((<[^>\n]*>|(?:\\.|[^()\\\n]|\((?:\\.|[^()\\\n]|\([^()\n]*\))*\))*)\)|<(?:(?:https?|file):\/\/[^<>\n]+|[#@][!&]?\d+|t:\d+(?::[tTdDfFR])?)>|(?:https?|file):\/\/[^\s<>`，。！？；]+/gi

export function localLabel(label: string, url: string) {
  let name = url.split(/[?#]/)[0].split(/[\\/]/).at(-1) || '文件'
  try {
    name = decodeURIComponent(name)
  } catch {
    // Invalid percent escapes still leave a readable basename.
  }
  const title = label.trim().replace(/^`+|`+$/g, '')
  const visible = title && !/^(?:file:|[a-z]:[\\/]|[\\/])/i.test(title) ? title : name
  return `\`${visible.replace(/[`\r\n]/g, '')}\``
}

export function linkText(value: string) {
  return value.replace(inline, (whole: string, label?: string, destination?: string) => {
    const url = (destination ?? whole).trim().replace(/^<|>$/g, '')
    if (/^file:\/\//i.test(url)) {
      const tail = destination === undefined ? (url.match(/[.,!;，。；)）]+$/)?.[0] ?? '') : ''
      return localLabel(label ?? '', url.slice(0, url.length - tail.length)) + tail
    }
    if (whole.startsWith('<') || !/^https?:\/\//i.test(url)) {
      return whole
    }
    if (destination !== undefined) {
      return `${whole.startsWith('!') ? '!' : ''}[${label}](<${url.replaceAll(' ', '%20')}>)`
    }
    const tail = url.match(/(?:[.,!?:;]|\*\*|\|\|)+$/)?.[0] ?? ''
    let end = url.length - tail.length
    let depth = 0
    for (let i = 0; i < end; i++) {
      if (url[i] === '(') {
        depth++
      }
      if (url[i] === ')' && --depth < 0) {
        end = i
        break
      }
    }
    return `<${url.slice(0, end)}>${url.slice(end)}`
  })
}

function cells(line: string) {
  const items: string[] = line.trim().match(/\\.|``[^\n]*?``|`[^`\n]*`|[^|\\`]+|./g) ?? []
  if (!items.includes('|')) {
    return []
  }
  if (items[0] === '|') {
    items.shift()
  }
  if (items.at(-1) === '|') {
    items.pop()
  }
  const columns = ['']
  for (const item of items) {
    if (item === '|') {
      columns.push('')
    } else {
      columns[columns.length - 1] += item
    }
  }
  return columns.map((cell) => cell.trim())
}

export function cleanLines(value: string) {
  const lines = value.split(/\r?\n/)
  const levels: number[] = []
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/.test(line)) {
      out.push('')
      continue
    }
    if (line.includes('|') && lines[i + 1]?.includes('|') && lines[i + 2]?.includes('|')) {
      const header = cells(line)
      const rule = cells(lines[i + 1])
      if (
        header.length &&
        header.length === rule.length &&
        rule.every((c) => /^:?-{3,}:?$/.test(c)) &&
        cells(lines[i + 2]).length
      ) {
        i++
        while (lines[i + 1]?.includes('|')) {
          const row = cells(lines[i + 1])
          if (!row.length) {
            break
          }
          const entries = row.map((cell, index) =>
            header[index] ? `${header[index]}：${cell || '—'}` : cell
          )
          out.push(`- ${entries.join(' · ')}`)
          i++
        }
        continue
      }
    }
    out.push(
      line.replace(/^[ \t]*(?=(?:[-+*]|\d+[.)])\s+)/, (indent) => {
        const depth = indent.replaceAll('\t', '    ').length
        while ((levels.at(-1) ?? 0) > depth) {
          levels.pop()
        }
        if (depth && levels.at(-1) !== depth) {
          levels.push(depth)
        }
        return '  '.repeat(Math.min(2, levels.length))
      })
    )
  }
  return out.join('\n').replace(/\n(?:[ \t]*\n){2,}/g, '\n\n')
}
