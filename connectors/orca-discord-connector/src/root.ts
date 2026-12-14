import { clipText, safeText } from './markdown.ts'

export type Root = { name: string; content: string }
const MORE = '…（完整说明见 Orca）'
const INTERNAL_ID = /([^\s`]?)[ \t]*`?\b(?:msg|ctx)_[0-9a-z]{6,}\b`?[ \t]*(?=(.?))/gi
const VIA_ID = /经由?[ \t]*(?=`?\b(?:msg|ctx)_[0-9a-z]{6,}\b)/gi

// Internal routing IDs are noise to readers; keep one space only between two Latin words.
const scrubIds = (line: string) =>
  line
    .replace(VIA_ID, '')
    .replace(INTERNAL_ID, (_m, before: string, after: string) =>
      /\w/.test(before) && /\w/.test(after) ? `${before} ` : before
    )

// Agent prose keeps its shape; headings collapse to ### so they never outshout the thread title.
export function tidyMarkdown(raw: string) {
  let fenced = false
  return safeText(raw ?? '')
    .split('\n')
    .map((line) => {
      if (/^\s*(?:```|~~~)/.test(line)) {
        fenced = !fenced
        return line
      }
      if (fenced) {
        return line
      }
      return scrubIds(line)
        .replace(/[（(]\s*[）)]/g, '')
        .replace(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/, '### $1')
        .replace(/\s+$/, '')
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// Cuts on a line or sentence boundary and keeps code fences balanced.
export function clipBlock(value: string, max: number, more = MORE) {
  const chars = Array.from(value)
  if (chars.length <= max) {
    return value
  }
  const room = Math.max(0, max - Array.from(more).length - 5)
  let cut = chars.slice(0, room).join('')
  const soft = Math.max(cut.lastIndexOf('\n'), cut.search(/[。！？][^。！？]*$/) + 1)
  if (soft > cut.length * 0.6) {
    cut = cut.slice(0, soft)
  }
  cut = cut.trimEnd()
  if ((cut.match(/^\s*(?:```|~~~)/gm)?.length ?? 0) % 2) {
    cut += '\n```'
  }
  return `${cut}\n${more}`
}

export function rootContent(input: {
  number: number
  title: string
  description: string
  doneMeans: string
  lane: string
  waitReason: string
}) {
  const wait = input.waitReason ? tidyMarkdown(input.waitReason).replace(/\s+/g, ' ') : ''
  const body = tidyMarkdown(input.description)
  const done = tidyMarkdown(input.doneMeans)
  const head = wait ? `等待：${clipText(wait, 200)}` : ''
  const trailer = `-# ${input.lane ? `${safeText(input.lane).replace(/\s+/g, ' ').trim()} · ` : ''}Item #${input.number}`
  const accept = done ? `**验收标准**\n${clipBlock(done, 300)}` : ''
  const fallback = !body && !done && !head ? safeText(input.title).trim() : ''
  const budget = 2000 - Array.from(trailer).length - Array.from(accept).length - 8
  const main = [head, clipBlock(body || fallback, Math.min(1500, budget - Array.from(head).length))]
    .filter(Boolean)
    .join('\n\n')
  const text = [main, accept].filter(Boolean).join('\n\n')
  return clipText(`${text}\n${trailer}`, 2000).trim()
}
