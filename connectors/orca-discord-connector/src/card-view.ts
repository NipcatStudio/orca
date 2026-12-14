import {
  ActionRowBuilder as AR,
  ButtonBuilder as BB,
  ButtonStyle as BS,
  StringSelectMenuBuilder as SM,
  StringSelectMenuOptionBuilder as SO
} from 'discord.js'
import { clipText, normalizeEmbedText, safeText } from './markdown.ts'
import { arrayOf, cardId, oneLine, type ArchiveQuestion } from './cards.ts'
import type { Card, CardArchive, FormState, Option } from './cards.ts'
import {
  FOOTER_BUTTON,
  FOOTER_FORM,
  FOOTER_REPLY,
  GREEN,
  ORANGE,
  archiveOptionLines,
  buttonTruncated,
  compactLines,
  type Field
} from './card-format.ts'

export function confirmedCard(title: string, description: string, footer: string) {
  const head = oneLine(title)
    .replace(/^✅[^·]*·\s*/, '')
    .trim()
  const body = [head ? `**${head}**` : '', safeText(description)].filter(Boolean).join('\n')
  return {
    author: { name: '✅ 已确认' },
    color: GREEN,
    description: clipText(body || '已确认。', 4096),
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

export function askEmbeds(input: {
  prompt: string
  context: string
  questions: ArchiveQuestion[]
  choices: Option[]
  form: boolean
  hasButtons: boolean
}) {
  const { prompt, context, questions, choices, form, hasButtons } = input
  const ctx = context ? normalizeEmbedText(context, 1500) : ''
  const footer = form ? FOOTER_FORM : hasButtons ? FOOTER_BUTTON : FOOTER_REPLY
  if (!form && hasButtons) {
    const question = questions[0]
    const options = question?.options.length ? question.options : choices
    const text = clipText(oneLine(question?.prompt || prompt) || '需要你拍板', 256)
    const optionBlock = buttonTruncated(options) ? compactLines(options, false) : ''
    if (ctx) {
      return [
        {
          author: { name: '🟠 待你决定' },
          color: ORANGE,
          description: ctx,
          fields: [
            {
              name: text,
              value: optionBlock ? clipText(optionBlock, 1024) : '直接点击下方按钮确认',
              inline: false
            }
          ],
          footer: { text: footer }
        }
      ]
    }
    return [
      {
        author: { name: '🟠 待你决定' },
        color: ORANGE,
        description: clipText(
          [`**${text}**`, optionBlock].filter(Boolean).join('\n\n') || '请选择你的决定',
          4096
        ),
        footer: { text: footer }
      }
    ]
  }
  if (form || questions.length > 1) {
    const fields: Field[] = questions.slice(0, 24).map((question, index) => {
      const lines = [question.multi ? '（可多选）' : '', compactLines(question.options, true)]
        .filter(Boolean)
        .join('\n')
      return {
        name: clipText(`${index + 1}. ${oneLine(question.prompt || prompt) || '请选择'}`, 256),
        value: clipText(lines || '请选择你的决定', 1024),
        inline: false
      }
    })
    if (questions.length > 4 && form && fields.length < 25) {
      fields.push({
        name: '提示',
        value: '前 4 题可用下方下拉菜单提交；其余问题请直接在本帖回复',
        inline: false
      })
    }
    if (!fields.length) {
      return [
        {
          author: { name: '🟠 待你决定' },
          color: ORANGE,
          description: clipText(
            ctx || `**${clipText(oneLine(prompt) || '需要你拍板', 256)}**`,
            4096
          ),
          footer: { text: footer }
        }
      ]
    }
    return [
      {
        author: { name: '🟠 待你决定' },
        color: ORANGE,
        ...(ctx ? { description: ctx } : {}),
        fields,
        footer: { text: footer }
      }
    ]
  }
  const question = questions[0]
  const options = question?.options.length ? question.options : choices
  const head = [
    ctx,
    question ? `**${clipText(oneLine(question.prompt || prompt) || '需要你拍板', 256)}**` : ''
  ]
    .filter(Boolean)
    .join('\n\n')
  const body = [
    head || `**${clipText(oneLine(prompt) || '需要你拍板', 256)}**`,
    options.length ? compactLines(options, false) : ''
  ]
    .filter(Boolean)
    .join('\n\n')
  return [
    {
      author: { name: '🟠 待你决定' },
      color: ORANGE,
      description: clipText(body, 4096),
      footer: { text: footer }
    }
  ]
}

export function formRows(card: Pick<Card, 'groupId' | 'questions'>, form: FormState) {
  const id = cardId(card.groupId)
  const rows: (AR<SM> | AR<BB>)[] = []
  const entries = card.questions
    .map((question, index) => ({ question, index }))
    .filter((entry) => entry.question.options.length > 0)
    .slice(0, 4)
  const chosenFor = (question: ArchiveQuestion, index: number) => {
    const picked = form.picked[String(index)] ?? []
    return picked.length ? picked : (form.defaults[String(index)] ?? [])
  }
  for (const { question, index } of entries) {
    const chosen = chosenFor(question, index)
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
  const states = entries.map(({ question, index }) => {
    const chosen = chosenFor(question, index)
      .map(Number)
      .filter((at) => Number.isInteger(at) && at >= 0 && at < question.options.length)
      .sort((a, b) => a - b)
    const recommended = question.options
      .map((option, at) => (option.recommended ? at : -1))
      .filter((at) => at >= 0)
    const expected = question.multi ? recommended : recommended.slice(0, 1)
    const same =
      expected.length > 0 &&
      chosen.length === expected.length &&
      chosen.every((at, i) => at === expected[i])
    return { chosen, same }
  })
  const allRecommended = states.every((state) => state.same)
  const empty = states.some((state) => state.chosen.length === 0)
  const action = allRecommended
    ? new BB().setStyle(BS.Primary).setLabel('⭐ 确认推荐方案').setCustomId(`orca:rec:${id}`)
    : new BB().setStyle(BS.Success).setLabel('✅ 确认选择').setCustomId(`orca:sub:${id}`)
  if (empty) {
    action.setDisabled(true)
  }
  rows.push(new AR<BB>().addComponents(action))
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
    archive.context ? normalizeEmbedText(archive.context, 1500) : '',
    archive.answer ? `**最终答案**：${clipText(oneLine(archive.answer), 1024)}` : ''
  ]
    .filter(Boolean)
    .join('\n\n')
  const footer =
    archive.origin === 'orca'
      ? '已确认 · 来自 Orca · 点击下方按钮收起'
      : '已确认 · 来自 Discord · 点击下方按钮收起'
  const fields: Field[] = archive.questions.slice(0, 10).map((question, index) => {
    const lines = [
      question.multi ? '（可多选）' : '',
      archiveOptionLines(question.options, arrayOf(archive.selected[index]).map(String))
    ]
      .filter(Boolean)
      .join('\n')
    const head = oneLine(question.prompt || archive.prompt) || archive.prompt
    return {
      name: clipText(`${index + 1}. ${head}`, 256),
      value: clipText(lines || '（无选项）', 1024),
      inline: false
    }
  })
  return {
    content: '',
    embeds: [
      {
        author: { name: '✅ 已确认' },
        color: GREEN,
        description: clipText(intro || '原问题详情', 4096),
        ...(fields.length ? { fields } : {}),
        footer: { text: footer }
      }
    ],
    components: [expandRow(archive.id, true)]
  }
}
