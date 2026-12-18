import {
  ActionRowBuilder as AR,
  ButtonBuilder as BB,
  ButtonStyle as BS,
  StringSelectMenuBuilder as SM,
  StringSelectMenuOptionBuilder as SO
} from 'discord.js'
import { cardId, cardTitle, type ArchiveQuestion } from './cards.ts'
import type { Card, FormState, Option } from './cards.ts'
import {
  FOOTER_OVERFLOW,
  FOOTER_REPLY,
  ORANGE,
  choiceLines,
  contextText,
  embedSize,
  flat,
  footerHint,
  longContext,
  questionHeading,
  splitSelectOption,
  cardText as clipText,
  type EmbedCard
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

export function askHead(mention: string, prompt: string, questionCount = 1) {
  const who = mention.replace(/\s*🟠 待你决定$/, '').trim()
  const title = cardTitle(prompt)
  if (questionCount > 1) {
    const count = `共 ${questionCount} 题`
    if (!prompt.trim() || title === '需要你拍板' || title.startsWith(`共 ${questionCount}`)) {
      return `${who} 需要你拍板 · ${count}`.trim()
    }
    return `${who} 需要你拍板（${count}）：${title}`.trim()
  }
  return `${who} 需要你拍板：${title}`.trim()
}

function formEmbeds(questions: ArchiveQuestion[], footerText: string): EmbedCard[] {
  const asked = questions.filter((q) => q.options.length > 0)
  const open = questions.filter((q) => !q.options.length && q.prompt.trim())
  const openEmbed: EmbedCard | null = open.length
    ? {
        color: ORANGE,
        title: '请直接回复',
        description: clipText(open.map((q) => `· ${flat(q.prompt)}`).join('\n'), 1024)
      }
    : null
  const shown = asked.slice(0, openEmbed ? 9 : 10)
  const titles = shown.map((question, index) =>
    questionHeading(question.prompt, index, asked.length, question.multi, 256)
  )
  const overhead =
    titles.reduce((sum, title) => sum + title.length, 0) +
    footerText.length +
    (openEmbed ? embedSize(openEmbed) : 0)
  const remaining = Math.max(0, 6000 - overhead)
  const perDesc = shown.length
    ? Math.min(4096, Math.max(40, Math.floor(remaining / shown.length)))
    : 0
  const embeds: EmbedCard[] = shown.map((question, index) => ({
    color: ORANGE,
    title: titles[index],
    description: choiceLines(question.options, perDesc)
  }))
  if (openEmbed) {
    embeds.push(openEmbed)
  }
  if (embeds.length) {
    embeds[embeds.length - 1] = { ...embeds.at(-1)!, footer: { text: footerText } }
  }
  return embeds
}

export function askView(input: AskInput) {
  const { questions, choices, form } = input
  const long = longContext(input.context)
  const inline = input.context && !long ? contextText(input.context) : ''
  const askedCount = questions.filter((q) => q.options.length > 0).length
  const head = askHead(input.mention, input.prompt, form ? Math.max(1, askedCount) : 1)
  const content = clipText([head, inline].filter(Boolean).join('\n'), 1900)
  if (form) {
    const footerText = footerHint(long, askedCount > 4 ? FOOTER_OVERFLOW : FOOTER_REPLY)
    return { content, embeds: formEmbeds(questions, footerText) }
  }
  if (choices.length) {
    const footerText = footerHint(long)
    const embed: EmbedCard = {
      color: ORANGE,
      description: choiceLines(choices, Math.min(4096, 6000 - footerText.length)),
      footer: { text: footerText }
    }
    return { content, embeds: [embed] }
  }
  const listed =
    questions.length > 1
      ? questions.map((q, i) => clipText(`Q${i + 1} · ${flat(q.prompt)}`, 200)).join('\n')
      : ''
  const hint = footerHint(long, '请在本帖回复，或到 Orca 确认')
  const body = [head, inline, listed].filter(Boolean).join('\n')
  return { content: `${clipText(body, 1900)}\n-# ${hint}`, embeds: [] }
}

export function formRows(card: Pick<Card, 'groupId' | 'questions'>, form: FormState) {
  const id = cardId(card.groupId)
  const rows: (AR<SM> | AR<BB>)[] = []
  const entries = card.questions
    .map((question, index) => ({ question, index }))
    .filter((entry) => entry.question.options.length > 0)
    .slice(0, 4)
  const multiQuestion = entries.length > 1
  const chosenFor = (index: number) => {
    const picked = form.picked[String(index)] ?? []
    return picked.length ? picked : (form.defaults[String(index)] ?? [])
  }
  for (const { question, index } of entries) {
    const chosen = chosenFor(index)
    const options = question.options.slice(0, 25)
    const promptText = flat(question.prompt) || `问题 ${index + 1}`
    const prefix = multiQuestion
      ? `Q${index + 1} · 请选择${question.multi ? '（可多选）' : ''}：`
      : `请选择${question.multi ? '（可多选）' : ''}：`
    const placeholder = clipText(`${prefix}${promptText}`, 150)
    const menu = new SM().setCustomId(`orca:sel:${id}:${index}`).setPlaceholder(placeholder)
    if (question.multi) {
      menu.setMinValues(1).setMaxValues(Math.min(25, options.length))
    }
    menu.addOptions(
      options.map((option, at) => {
        const { label, description } = splitSelectOption(option, at, index, multiQuestion)
        const item = new SO().setLabel(label).setValue(String(at))
        if (description) {
          item.setDescription(description)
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
