import {
  ActionRowBuilder as AR,
  ButtonBuilder as BB,
  ButtonStyle as BS,
  StringSelectMenuBuilder as SM,
  StringSelectMenuOptionBuilder as SO
} from 'discord.js'
import { cardId, cardTitle, resolvedPicks, type ArchiveQuestion } from './cards.ts'
import type { Card, FormState, Option } from './cards.ts'
import {
  FOOTER_OVERFLOW,
  FOOTER_REPLY,
  ORANGE,
  choiceLines,
  compactSelectLabel,
  compactToggleLabel,
  contextText,
  embedSize,
  flat,
  footerHint,
  longContext,
  optionKeysSummary,
  questionHeading,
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

export type FormRowsOptions = {
  preferButtons?: boolean
  maxControls?: number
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

function selectRowFor(
  id: string,
  question: ArchiveQuestion,
  index: number,
  chosen: string[],
  multiQuestion: boolean
) {
  const options = question.options.slice(0, 25)
  const keys = optionKeysSummary(options.length)
  const prefix = multiQuestion
    ? `Q${index + 1} · ${question.multi ? '可多选' : '请选择'} `
    : `${question.multi ? '可多选' : '请选择'} `
  const placeholder = clipText(`${prefix}${keys}`, 150)
  const menu = new SM().setCustomId(`orca:sel:${id}:${index}`).setPlaceholder(placeholder)
  if (question.multi) {
    menu.setMinValues(1).setMaxValues(Math.min(25, options.length))
  }
  menu.addOptions(
    options.map((option, at) => {
      const item = new SO()
        .setLabel(compactSelectLabel(option, at, index, multiQuestion))
        .setValue(String(at))
      if (chosen.includes(String(at))) {
        item.setDefault(true)
      }
      return item
    })
  )
  return new AR<SM>().addComponents(menu)
}

function buttonRowFor(id: string, question: ArchiveQuestion, index: number, chosen: string[]) {
  const row = new AR<BB>()
  question.options.slice(0, 5).forEach((option, at) => {
    const picked = chosen.includes(String(at))
    row.addComponents(
      new BB()
        .setStyle(picked ? BS.Primary : BS.Secondary)
        .setLabel(compactToggleLabel(option, at, picked))
        .setCustomId(`orca:opt:${id}:${index}:${at}`)
    )
  })
  return row
}

export function formRows(
  card: Pick<Card, 'groupId' | 'questions'>,
  form: FormState,
  options: FormRowsOptions = {}
) {
  const id = cardId(card.groupId)
  const rows: (AR<SM> | AR<BB>)[] = []
  const entries = card.questions
    .map((question, index) => ({ question, index }))
    .filter((entry) => entry.question.options.length > 0)
    .slice(0, 4)
  if (!entries.length) {
    return rows
  }
  const multiQuestion = entries.length > 1
  const useButtons = entries.map(
    ({ question }) => options.preferButtons === true && question.options.length <= 5
  )
  // Downgrade the widest button rows to compact selects if total child controls would break the budget.
  if (options.maxControls !== undefined) {
    const totalControls = () =>
      entries.reduce(
        (sum, entry, i) => sum + (useButtons[i] ? entry.question.options.length : 1),
        0
      )
    while (totalControls() > options.maxControls) {
      let widest = -1
      for (let i = 0; i < entries.length; i++) {
        if (
          useButtons[i] &&
          (widest === -1 ||
            entries[i]!.question.options.length > entries[widest]!.question.options.length)
        ) {
          widest = i
        }
      }
      if (widest === -1) {
        break
      }
      useButtons[widest] = false
    }
  }
  entries.forEach(({ question, index }, at) => {
    const chosen = resolvedPicks(question, index, form, false)
    rows.push(
      useButtons[at]
        ? buttonRowFor(id, question, index, chosen)
        : selectRowFor(id, question, index, chosen, multiQuestion)
    )
  })
  const states = entries.map(({ question, index }) => {
    const chosen = resolvedPicks(question, index, form, false)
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
    .setLabel(allRecommended ? '按推荐提交' : '确认提交')
    .setCustomId(`orca:${allRecommended ? 'rec' : 'sub'}:${id}`)
  if (states.some((state) => state.chosen.length === 0)) {
    action.setDisabled(true)
  }
  rows.push(new AR<BB>().addComponents(action))
  return rows
}
