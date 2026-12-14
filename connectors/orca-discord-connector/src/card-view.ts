import {
  ActionRowBuilder as AR,
  ButtonBuilder as BB,
  ButtonStyle as BS,
  StringSelectMenuBuilder as SM,
  StringSelectMenuOptionBuilder as SO
} from 'discord.js'
import { clipText, normalizeEmbedText, safeText } from './markdown.ts'
import {
  arrayOf,
  cardId,
  oneLine,
  readArchive,
  writeArchive,
  type ArchiveQuestion
} from './cards.ts'
import type { Card, CardArchive, FormState, Option } from './cards.ts'
import type { State } from './state.ts'
export function confirmedCard(title: string, description: string, footer: string) {
  return {
    title: clipText(oneLine(title), 256),
    color: 0x22c55e,
    description: clipText(safeText(description), 4096),
    footer: { text: footer }
  }
}
export function expandRow(archiveId: string, expanded: boolean) {
  const label = expanded ? '🔼 收起原问题' : '📄 展开原问题'
  const button = new BB()
    .setStyle(BS.Secondary)
    .setLabel(label)
    .setCustomId(`orca:exp:${archiveId}:${expanded ? 0 : 1}`)
  return new AR<BB>().addComponents(button)
}
export function confirmedEdit(
  title: string,
  description: string,
  footer: string,
  archiveId?: string
) {
  return {
    content: '',
    embeds: [confirmedCard(title, description, footer)],
    components: archiveId ? [expandRow(archiveId, false)] : []
  }
}
function orcaSummary(reply?: string) {
  return reply ? `**主人在 Orca 回复**：${clipText(oneLine(reply), 500)}` : '已在 Orca 完成确认。'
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
    answer: input.reply ? `主人在 Orca 回复：${input.reply}` : '已在 Orca 完成确认',
    summary: orcaSummary(input.reply),
    footer: '双向已同步 · 来自 Orca',
    selected: existing?.selected ?? [],
    origin: 'orca',
    channel: input.channel,
    message: input.message
  })
  return orcaConfirmedEdit(input.prompt, input.reply, id)
}
export function optionLines(options: Option[]) {
  return options
    .map((option, i) => {
      const detail = option.detail ? ` — ${safeText(option.detail).trim()}` : ''
      const star = option.recommended ? ' ⭐ 推荐' : ''
      return `**${i + 1}.** ${safeText(option.label).trim()}${detail}${star}`
    })
    .join('\n')
}
function archiveOptionLines(options: Option[], selected: string[]) {
  return options
    .map((option, i) => {
      const label = safeText(option.label).trim()
      const detail = option.detail ? ` — ${safeText(option.detail).trim()}` : ''
      const picked = selected.some((value) => safeText(value).trim() === label)
      const star = option.recommended ? ' ⭐ 推荐' : ''
      const mark = picked ? '✅' : '▫️'
      return `${mark} **${i + 1}.** ${label}${detail}${star}${picked ? ' **（已选）**' : ''}`
    })
    .join('\n')
}
function splitLines(body: string, limit: number) {
  const parts: string[] = []
  let current = ''
  for (const line of body.split('\n')) {
    const next = current ? `${current}\n${line}` : line
    if (current && Array.from(next).length > limit) {
      parts.push(current)
      current = clipText(line, limit)
    } else {
      current = clipText(next, limit)
    }
  }
  if (current || !parts.length) {
    parts.push(current)
  }
  return parts
}
function embedParts(title: string, body: string, footer: string, color: number) {
  const clipped = clipText(title, 250)
  return splitLines(body, 4000).map((description, index) => ({
    title: index ? `${clipped}（续）` : clipText(title, 256),
    color,
    description,
    footer: { text: footer }
  }))
}
export function askEmbeds(input: {
  prompt: string
  context: string
  questions: ArchiveQuestion[]
  choices: Option[]
  form: boolean
  hasButtons: boolean
}) {
  const { prompt, context, questions, choices, form, hasButtons } = input
  const footer = form
    ? '使用下方下拉菜单选择后点击提交，或直接在本帖回复'
    : hasButtons
      ? '点击下方按钮直接确认，或直接在本帖回复自定义意见'
      : '请在本帖回复你的决定，或到 Orca 确认'
  if (questions.length <= 1) {
    const question = questions[0]
    const parts = [
      normalizeEmbedText(context, 2400),
      question?.multi ? '（可多选）' : '',
      optionLines(question?.options ?? choices)
    ]
    return [
      {
        title: prompt,
        color: 0xf97316,
        description: clipText(parts.filter(Boolean).join('\n\n') || '请选择你的决定', 4096),
        footer: { text: footer }
      }
    ]
  }
  const overflow = questions.length > 4 && form
  return questions.slice(0, 10).flatMap((question, index) => {
    const parts = [
      index === 0 ? normalizeEmbedText(context, 2400) : '',
      question.multi ? '（可多选）' : '',
      optionLines(question.options)
    ]
    const title = clipText(
      oneLine(`问题 ${index + 1}/${questions.length}：${question.prompt || prompt}`),
      250
    )
    const note =
      index === 0 && overflow ? '前 4 题可用下方下拉菜单提交；其余问题请直接在本帖回复' : footer
    return embedParts(title, parts.filter(Boolean).join('\n\n') || '请选择你的决定', note, 0xf97316)
  })
}
export function formRows(card: Pick<Card, 'groupId' | 'questions'>, form: FormState) {
  const id = cardId(card.groupId)
  const rows: (AR<SM> | AR<BB>)[] = []
  const entries = card.questions
    .map((question, index) => ({ question, index }))
    .filter((entry) => entry.question.options.length > 0)
    .slice(0, 4)
  for (const { question, index } of entries) {
    const picked = form.picked[String(index)] ?? []
    const chosen = picked.length ? picked : (form.defaults[String(index)] ?? [])
    const options = question.options.slice(0, 25)
    const placeholder =
      clipText(oneLine(question.prompt || `问题 ${index + 1}`), 150) || `问题 ${index + 1}`
    const menu = new SM().setCustomId(`orca:sel:${id}:${index}`).setPlaceholder(placeholder)
    if (question.multi) {
      menu.setMinValues(1).setMaxValues(Math.min(25, options.length))
    }
    menu.addOptions(
      options.map((option, at) => {
        const label = clipText(safeText(option.label).trim() || `选项 ${at + 1}`, 100)
        const item = new SO().setLabel(label).setValue(String(at))
        const description = clipText(safeText(option.detail ?? '').trim(), 100)
        if (description) {
          item.setDescription(description)
        }
        if (option.recommended) {
          item.setEmoji('⭐')
        }
        if (chosen.includes(String(at))) {
          item.setDefault(true)
        }
        return item
      })
    )
    rows.push(new AR<SM>().addComponents(menu))
  }
  if (!rows.length) {
    return rows
  }
  const actions = new AR<BB>()
  const every = entries.every(({ question }) =>
    question.options.some((option) => option.recommended)
  )
  if (every) {
    const rec = new BB()
      .setStyle(BS.Primary)
      .setLabel('⭐ 一键按推荐确认')
      .setCustomId(`orca:rec:${id}`)
    actions.addComponents(rec)
  }
  const sub = new BB()
    .setStyle(BS.Success)
    .setLabel('✅ 提交当前选择')
    .setCustomId(`orca:sub:${id}`)
  actions.addComponents(sub)
  rows.push(actions)
  return rows
}
export function collapsedEdit(archive: CardArchive) {
  const orca = archive.origin === 'orca'
  const title = orca ? `✅ 已在 Orca 确认 · ${archive.prompt}` : `✅ 已确认 · ${archive.prompt}`
  const description =
    archive.summary || (orca ? '已在 Orca 完成确认。' : `**你的选择**：${archive.answer}`)
  const footer =
    archive.footer || (orca ? '双向已同步 · 来自 Orca' : '已同步回 Orca · 来自 Discord')
  return confirmedEdit(title, description, footer, archive.id)
}
export function expandedEdit(archive: CardArchive) {
  const intro = [
    archive.context ? normalizeEmbedText(archive.context, 2400) : '',
    archive.answer ? `**最终答案**：${clipText(oneLine(archive.answer), 1500)}` : ''
  ]
    .filter(Boolean)
    .join('\n\n')
  const footer =
    archive.origin === 'orca'
      ? '已确认 · 来自 Orca · 点击下方按钮收起'
      : '已确认 · 来自 Discord · 点击下方按钮收起'
  const head = embedParts(
    oneLine(`📄 原问题 · ${archive.prompt}`),
    intro || '原问题详情',
    footer,
    0x22c55e
  )
  const questions = archive.questions.slice(0, 9).flatMap((question, index) => {
    const lines = archiveOptionLines(question.options, arrayOf(archive.selected[index]).map(String))
    const body = [question.multi ? '（可多选）' : '', lines].filter(Boolean).join('\n')
    const title = clipText(
      oneLine(
        `问题 ${index + 1}/${archive.questions.length}：${question.prompt || archive.prompt}`
      ),
      250
    )
    return embedParts(title, body || '（无选项）', footer, 0x22c55e)
  })
  return { content: '', embeds: [...head, ...questions], components: [expandRow(archive.id, true)] }
}
