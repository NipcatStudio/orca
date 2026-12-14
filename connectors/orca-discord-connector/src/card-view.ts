import {
  ActionRowBuilder as AR,
  ButtonBuilder as BB,
  ButtonStyle as BS,
  StringSelectMenuBuilder as SM,
  StringSelectMenuOptionBuilder as SO
} from 'discord.js'
import { clipText } from './markdown.ts'
import { cardId, cardTitle, type ArchiveQuestion } from './cards.ts'
import type { Card, FormState, Option } from './cards.ts'
import {
  FOOTER_REPLY,
  ORANGE,
  choiceLines,
  contextText,
  flat,
  longContext,
  optionLabel,
  plainChoices,
  recommendedOf,
  type Field
} from './card-format.ts'
export * from './card-done.ts'

type AskInput = {
  mention: string
  prompt: string
  context: string
  questions: ArchiveQuestion[]
  choices: Option[]
  form: boolean
}

export const askHead = (mention: string, prompt: string) =>
  `${mention.replace(/\s*🟠 待你决定$/, '')} 需要你拍板：${cardTitle(prompt)}`.trim()

function formFields(questions: ArchiveQuestion[]) {
  const asked = questions.filter((q) => q.options.length > 0)
  const open = questions.filter((q) => !q.options.length && q.prompt.trim())
  const fields: Field[] = asked.slice(0, 23).map((question, index) => {
    const rec = recommendedOf(question.options)
    const listed =
      index >= 4 ? `可选：${question.options.map((o) => flat(o.label)).join(' / ')}` : ''
    const value = [
      listed,
      rec.length ? `推荐：${rec.join('、')}` : '',
      question.multi ? '可多选' : ''
    ]
      .filter(Boolean)
      .join(' · ')
    return {
      name: clipText(`${index + 1} · ${flat(question.prompt) || '请选择'}`, 256),
      value: clipText(value || '请在下方选择', 1024),
      inline: false
    }
  })
  if (asked.length > 4) {
    fields.push({
      name: '其余问题',
      value: '前 4 题可在下方选择，其余请直接回复本帖',
      inline: false
    })
  }
  if (open.length) {
    const lines = open.map((q) => `· ${flat(q.prompt)}`).join('\n')
    fields.push({ name: '请直接回复', value: clipText(lines, 1024), inline: false })
  }
  return fields
}

export function askView(input: AskInput) {
  const { questions, choices, form } = input
  const head = askHead(input.mention, input.prompt)
  const inline = input.context && !longContext(input.context) ? contextText(input.context) : ''
  const embed = (description: string, fields?: Field[]) => ({
    color: ORANGE,
    ...(description ? { description: clipText(description, 4096) } : {}),
    ...(fields?.length ? { fields } : {}),
    footer: { text: FOOTER_REPLY }
  })
  if (form) {
    return { content: head, embeds: [embed(inline, formFields(questions))] }
  }
  if (choices.length && !plainChoices(choices)) {
    const description = [inline, choiceLines(choices)].filter(Boolean).join('\n\n')
    return { content: head, embeds: [embed(description)] }
  }
  const listed =
    !choices.length && questions.length > 1
      ? questions.map((q, i) => clipText(`${i + 1} · ${flat(q.prompt)}`, 200)).join('\n')
      : ''
  const hint = choices.length ? FOOTER_REPLY : '请在本帖回复，或到 Orca 确认'
  const body = [head, inline, listed].filter(Boolean).join('\n')
  return { content: `${clipText(body, 1900)}\n-# ${hint}`, embeds: [] }
}

export function formRows(
  card: Pick<Card, 'groupId' | 'questions'>,
  form: FormState,
  numbered = true
) {
  const id = cardId(card.groupId)
  const rows: (AR<SM> | AR<BB>)[] = []
  const entries = card.questions
    .map((question, index) => ({ question, index }))
    .filter((entry) => entry.question.options.length > 0)
    .slice(0, 4)
  const chosenFor = (index: number) => {
    const picked = form.picked[String(index)] ?? []
    return picked.length ? picked : (form.defaults[String(index)] ?? [])
  }
  for (const { question, index } of entries) {
    const chosen = chosenFor(index)
    const options = question.options.slice(0, 25)
    const placeholder =
      clipText(flat(question.prompt) || `问题 ${index + 1}`, 150) || `问题 ${index + 1}`
    const menu = new SM().setCustomId(`orca:sel:${id}:${index}`).setPlaceholder(placeholder)
    if (question.multi) {
      menu.setMinValues(1).setMaxValues(Math.min(25, options.length))
    }
    menu.addOptions(
      options.map((option, at) => {
        const name = optionLabel(option, at)
        const label = clipText(numbered ? `${index + 1} · ${name}` : name, 100)
        const item = new SO().setLabel(label).setValue(String(at))
        const detail = flat(option.detail ?? '')
        const description = option.recommended ? (detail ? `推荐 · ${detail}` : '推荐') : detail
        if (description) {
          item.setDescription(clipText(description, 100))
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
    const chosen = chosenFor(index)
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
  const action = new BB()
    .setStyle(BS.Primary)
    .setLabel(allRecommended ? '按推荐提交' : '提交选择')
    .setCustomId(`orca:${allRecommended ? 'rec' : 'sub'}:${id}`)
  if (states.some((state) => state.chosen.length === 0)) {
    action.setDisabled(true)
  }
  rows.push(new AR<BB>().addComponents(action))
  return rows
}
