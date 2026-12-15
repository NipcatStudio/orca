import { clipBlock } from './root.ts'
import { arrayOf, cardTitle, writeArchive, type CardArchive } from './cards.ts'
import {
  META_DISCORD,
  META_ORCA,
  META_ORCA_ECHO,
  NEUTRAL,
  cardText as clipText,
  choiceLines,
  fitFields,
  contextText,
  flat,
  longContext,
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

export function toggleId(
  id: string,
  { prompt, questions, context }: Pick<CardArchive, 'prompt' | 'questions' | 'context'>
) {
  const [question] = questions
  if (questions.length > 1 || (context.trim() && !longContext(context))) {
    return id
  }
  const title = cardTitle(prompt)
  if (title !== flat(prompt) || title !== flat(question?.prompt || prompt)) {
    return id
  }
  return question?.options.some((option) => option.detail?.trim()) ? id : undefined
}

export function writeConfirmation(...args: Parameters<typeof writeArchive>) {
  return toggleId(writeArchive(...args), args[2])
}

export const collapsedEdit = (archive: CardArchive) =>
  confirmedEdit(archive, toggleId(archive.id, archive))

export function expandedEdit(archive: CardArchive) {
  const fields: Field[] = archive.questions.slice(0, 10).map((question, index) => ({
    name: clipText(`${index + 1} · ${flat(question.prompt || archive.prompt) || '问题'}`, 256),
    value:
      choiceLines(question.options, 1024, arrayOf(archive.selected[index]).map(String)) ||
      '（无选项）',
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
        ...(fields.length ? { fields: fitFields(fields, 6000 - description.length) } : {})
      }
    ],
    components: [toggleRow(archive.id, true)]
  }
}
