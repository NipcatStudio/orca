import { clipText } from './markdown.ts'
import { clipBlock } from './root.ts'
import { arrayOf, cardTitle, type CardArchive } from './cards.ts'
import type { Option } from './cards.ts'
import {
  META_DISCORD,
  META_ORCA,
  META_ORCA_ECHO,
  NEUTRAL,
  contextText,
  flat,
  toggleRow,
  type Field
} from './card-format.ts'

type Done = Pick<CardArchive, 'prompt' | 'answer' | 'origin' | 'summary'>
const MAX_ANSWER_LINES = 6

const echoed = (summary: string) => summary === META_ORCA_ECHO || summary.startsWith('**回复内容**')

export function doneContent(archive: Done) {
  const head = `✅ **已确认**：${cardTitle(archive.prompt)}`
  if (archive.origin === 'orca') {
    return `${head}\n-# ${echoed(archive.summary) ? META_ORCA_ECHO : META_ORCA}`
  }
  const lines = archive.answer.split('\n').map(flat).filter(Boolean)
  const shown = lines.slice(0, MAX_ANSWER_LINES).map((line) => `> ${clipText(line, 160)}`)
  if (lines.length > MAX_ANSWER_LINES) {
    shown[MAX_ANSWER_LINES - 1] = `> …（共 ${lines.length} 项）`
  }
  return `${clipText([head, ...shown].join('\n'), 1900)}\n-# ${META_DISCORD}`
}

export function confirmedEdit(archive: Done, archiveId?: string) {
  return {
    content: doneContent(archive),
    embeds: [],
    components: archiveId ? [toggleRow(archiveId, false)] : []
  }
}

export const collapsedEdit = (archive: CardArchive) => confirmedEdit(archive, archive.id)

export function optionLines(options: Option[], selected: string[]) {
  const picked = new Set(selected.map(flat))
  return options
    .map((option) => {
      const label = flat(option.label)
      const tag = option.recommended ? '（推荐）' : ''
      return clipText(picked.has(label) ? `**✓ ${label}**${tag}` : `${label}${tag}`, 120)
    })
    .join('\n')
}

export function expandedEdit(archive: CardArchive) {
  const fields: Field[] = archive.questions.slice(0, 10).map((question, index) => ({
    name: clipText(`${index + 1} · ${flat(question.prompt || archive.prompt) || '问题'}`, 256),
    value: clipText(
      optionLines(question.options, arrayOf(archive.selected[index]).map(String)) || '（无选项）',
      1024
    ),
    inline: false
  }))
  const context = archive.context ? clipBlock(contextText(archive.context), 600, '…') : ''
  const description = context || (fields.length ? '' : clipText(flat(archive.prompt), 600))
  return {
    content: doneContent(archive),
    embeds: [
      {
        color: NEUTRAL,
        ...(description ? { description } : {}),
        ...(fields.length ? { fields } : {})
      }
    ],
    components: [toggleRow(archive.id, true)]
  }
}
