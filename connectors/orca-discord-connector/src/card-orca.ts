import { cardId, oneLine, readArchive, writeArchive } from './cards.ts'
import { confirmedEdit } from './card-view.ts'
import { clipText } from './markdown.ts'
import type { State } from './state.ts'

function orcaSummary(reply?: string) {
  return reply ? `**回复内容**：${clipText(oneLine(reply), 500)}` : '已在 Orca 完成确认。'
}

export function orcaConfirmedEdit(prompt: string, reply?: string, archiveId?: string) {
  return confirmedEdit(
    `✅ 已在 Orca 确认 · ${prompt}`,
    orcaSummary(reply),
    '双向已同步 · 来自 Orca',
    archiveId
  )
}

export function orcaArchiveEdit(
  state: State,
  group: string,
  input: { prompt: string; reply?: string; channel: string; message: string }
) {
  const existing = readArchive(state, cardId(group))
  const id = writeArchive(state, group, {
    prompt: input.prompt,
    context: existing?.context ?? '',
    questions: existing?.questions ?? [],
    answer: input.reply ?? '已在 Orca 完成确认',
    summary: orcaSummary(input.reply),
    footer: '双向已同步 · 来自 Orca',
    selected: existing?.selected ?? [],
    origin: 'orca',
    channel: input.channel,
    message: input.message
  })
  return orcaConfirmedEdit(input.prompt, input.reply, id)
}
