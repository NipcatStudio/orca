import { open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { BOT_MEMORY_ARCHIVE_TOPIC } from '#shared/bots/soul-memory/bot-memory-archive'
import {
  sliceAtCodeUnitLimit,
  sliceTailAtCodeUnitLimit
} from '#shared/text/surrogate-safe-text-slice'

export const TIDY_UP_MEMORY_FILES = { topic: 3_000, topics: 12_000, archive: 6_000 } as const
export type TidyUpMemoryFile = { name: string; text: string }

const OMITTED = '\n…\n'
const topicHeading = (name: string) => `## memory/${name}.md\n`

function topicSample(text: string, limit: number): string {
  if (text.length <= limit) {
    return text
  }
  if (limit < OMITTED.length + 4) {
    return sliceTailAtCodeUnitLimit(text, limit)
  }
  const start = sliceAtCodeUnitLimit(text, Math.floor(limit / 5))
  const boundary = start.lastIndexOf('\n')
  const head = boundary > 0 ? start.slice(0, boundary).trimEnd() : start
  const end = sliceTailAtCodeUnitLimit(text, limit - head.length - OMITTED.length)
  const tail = text[text.length - end.length - 1] === '\n' ? end : end.slice(end.indexOf('\n') + 1)
  return head + OMITTED + tail
}

export function memoryFilesText(files: readonly TidyUpMemoryFile[]): {
  topics: string
  archive: string
} {
  let left: number = TIDY_UP_MEMORY_FILES.topics
  const topics: string[] = []
  for (const { name, text } of files) {
    if (name === BOT_MEMORY_ARCHIVE_TOPIC || left <= 0) {
      continue
    }
    const heading = topicHeading(name)
    const room = left - heading.length - (topics.length ? 2 : 0)
    if (room <= 0) {
      continue
    }
    const shown = topicSample(text.trim(), Math.min(TIDY_UP_MEMORY_FILES.topic, room))
    left = room - shown.length
    topics.push(heading + shown)
  }
  const archive = files.find(({ name }) => name === BOT_MEMORY_ARCHIVE_TOPIC)?.text.trim() ?? ''
  return {
    topics: topics.join('\n\n'),
    archive: sliceTailAtCodeUnitLimit(archive, TIDY_UP_MEMORY_FILES.archive)
  }
}

async function readSample(path: string, limit: number, archive: boolean): Promise<string> {
  const handle = await open(path, 'r')
  try {
    const { size } = await handle.stat()
    const window = limit * 3 + 3
    const read = async (offset: number, length: number) => {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, offset)
      return buffer.subarray(0, bytesRead)
    }
    if (size <= window * (archive ? 1 : 2)) {
      const text = (await read(0, size)).toString('utf8').trim()
      return archive ? sliceTailAtCodeUnitLimit(text, limit) : topicSample(text, limit)
    }
    const end = await read(size - window, window)
    let skip = 0
    while ((end[skip] & 0xc0) === 0x80) {
      skip++
    }
    const tail = end.toString('utf8', skip).trimEnd()
    if (archive) {
      return sliceTailAtCodeUnitLimit(tail, limit)
    }
    const head = new StringDecoder('utf8').write(await read(0, window)).trimStart()
    return topicSample(head + OMITTED + tail, limit)
  } finally {
    await handle.close()
  }
}

export async function memoryFiles(folder: string): Promise<TidyUpMemoryFile[]> {
  const dir = join(folder, 'memory')
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const topics: { name: string; mtimeMs: number }[] = []
  const files: TidyUpMemoryFile[] = []
  for (const entry of entries) {
    if ((!entry.isFile() && !entry.isSymbolicLink()) || !entry.name.endsWith('.md')) {
      continue
    }
    const name = entry.name.slice(0, -3)
    const path = join(dir, entry.name)
    const info = await stat(path).catch(() => null)
    if (!info?.isFile()) {
      continue
    }
    if (name === BOT_MEMORY_ARCHIVE_TOPIC) {
      const text = await readSample(path, TIDY_UP_MEMORY_FILES.archive, true).catch(() => '')
      if (text) {
        files.push({ name, text })
      }
    } else {
      topics.push({ name, mtimeMs: info.mtimeMs })
    }
  }
  topics.sort(
    (first, second) =>
      second.mtimeMs - first.mtimeMs ||
      (first.name < second.name ? -1 : first.name > second.name ? 1 : 0)
  )
  let left: number = TIDY_UP_MEMORY_FILES.topics
  for (const { name } of topics) {
    if (left <= 0) {
      break
    }
    const room = left - topicHeading(name).length - (left < TIDY_UP_MEMORY_FILES.topics ? 2 : 0)
    if (room <= 0) {
      continue
    }
    const limit = Math.min(room, TIDY_UP_MEMORY_FILES.topic)
    const text = await readSample(join(dir, `${name}.md`), limit, false).catch(() => '')
    if (text.trim()) {
      files.push({ name, text })
      left = room - text.length
    }
  }
  return files
}
