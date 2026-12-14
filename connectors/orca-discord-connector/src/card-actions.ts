import { MessageFlags, type ButtonInteraction, type StringSelectMenuInteraction } from 'discord.js'
import { Problem } from './config.ts'
import { quiet, safeText } from './markdown.ts'
import type { Account } from './account.ts'
import type { Choice } from './state.ts'
import {
  cardId,
  cardOf,
  cardTitle,
  formAnswer,
  formOf,
  pickedLabels,
  readArchive,
  resolvedPicks,
  saveForm,
  writeArchive
} from './cards.ts'
import type { ArchiveQuestion, Card } from './cards.ts'
import { askEmbeds, collapsedEdit, confirmedEdit, expandedEdit, formRows } from './card-view.ts'
import { decide } from './buttons.ts'
type Interaction = ButtonInteraction | StringSelectMenuInteraction
type Pick = { question: ArchiveQuestion; labels: string[]; index: number }
function owned(account: Account, i: Interaction) {
  return (
    account.api.config.ownerIds.includes(i.user.id) &&
    i.message.author.id === account.api.client.user?.id
  )
}
async function reject(i: Interaction, content: string) {
  await i.reply({ content, flags: MessageFlags.Ephemeral })
}
export async function handleClick(account: Account, i: Interaction) {
  const id = i.customId
  if (id.startsWith('orca:exp:')) {
    await expand(account, i, id)
    return
  }
  if (id.startsWith('orca:sel:')) {
    await select(account, i as StringSelectMenuInteraction, id)
    return
  }
  if (id.startsWith('orca:sub:') || id.startsWith('orca:rec:')) {
    await submit(account, i, id)
    return
  }
  await choose(account, i as ButtonInteraction)
}
async function expand(account: Account, i: Interaction, id: string) {
  const { state } = account.api
  const [, , archiveId, flag] = id.split(':')
  const archive = archiveId ? readArchive(state, archiveId) : null
  const target = archive && i.channelId === archive.channel && i.message.id === archive.message
  if (!archive || !target || !owned(account, i)) {
    await reject(i, 'This decision is not available.')
    return
  }
  await i.deferUpdate()
  const body = flag === '1' ? expandedEdit(archive) : collapsedEdit(archive)
  await i.editReply({ ...body, components: body.components as never, allowedMentions: quiet })
}
async function select(account: Account, i: StringSelectMenuInteraction, id: string) {
  const { state } = account.api
  const [, , cardKey, indexText] = id.split(':')
  const card = cardKey ? cardOf(state, cardKey) : null
  const index = Number(indexText)
  const question = card?.questions[index]
  const target = card && i.channelId === card.channel && i.message.id === card.message
  if (!card || !question || !target || !owned(account, i)) {
    await reject(i, 'This decision is not available.')
    return
  }
  if (state.decided(card.groupId)) {
    await reject(i, 'Already handled.')
    return
  }
  await i.deferUpdate()
  const form = formOf(state, card.groupId, card.questions)
  const values = (Array.isArray(i.values) ? i.values : []).filter(
    (value): value is string => typeof value === 'string'
  )
  form.picked[String(index)] = question.multi ? values : values.slice(0, 1)
  saveForm(state, card.groupId, form)
  const embeds = askEmbeds({
    prompt: cardTitle(card.prompt),
    context: card.context,
    questions: card.questions,
    choices: [],
    form: true,
    hasButtons: false
  })
  await i.editReply({
    content: card.mention,
    embeds,
    components: formRows(card, form) as never,
    allowedMentions: quiet
  })
}
async function submit(account: Account, i: Interaction, id: string) {
  const { state } = account.api
  const [, kind, cardKey] = id.split(':')
  const card = cardKey ? cardOf(state, cardKey) : null
  const target = card && i.channelId === card.channel && i.message.id === card.message
  if (!card || !target || !owned(account, i)) {
    await reject(i, 'This decision is not available.')
    return
  }
  if (state.decided(card.groupId)) {
    await reject(i, 'Already handled.')
    return
  }
  const form = formOf(state, card.groupId, card.questions)
  const entries = card.questions
    .map((question, index) => ({ question, index }))
    .filter((entry) => entry.question.options.length > 0)
    .slice(0, 4)
  const picks: Pick[] = []
  for (const { question, index } of entries) {
    const labels = pickedLabels(question, resolvedPicks(question, index, form, kind === 'rec'))
    if (!labels.length) {
      await reject(i, `请先完成第 ${index + 1} 题的选择`)
      return
    }
    picks.push({ question, labels, index })
  }
  if (!picks.length) {
    await reject(i, '请先完成第 1 题的选择')
    return
  }
  const answer = formAnswer(card.questions, picks)
  await i.deferUpdate()
  try {
    await confirm(account, i, card, id, answer, picks)
  } catch (e) {
    account.warn('decision', e)
    await i.followUp({ content: 'Check this decision in Orca.', flags: MessageFlags.Ephemeral })
  }
}
async function confirm(
  account: Account,
  i: Interaction,
  card: Card,
  id: string,
  answer: string,
  picks: Pick[]
) {
  const { state } = account.api
  if (await account.inbox.muted(card.external)) {
    throw new Problem('Thread muted.')
  }
  const choice: Choice = {
    ...card.decision,
    groupId: card.groupId,
    message: card.message,
    channel: card.channel,
    external: card.external,
    label: answer,
    prompt: card.prompt
  }
  const accepted = await decide(state, account.host, account.inbox.botId, id, choice, i.message.id)
  if (!accepted) {
    await i.followUp({ content: 'Already handled.', flags: MessageFlags.Ephemeral })
    return
  }
  const summary =
    card.questions.length > 1 ? `**你的选择**：\n${answer}` : `**你的选择**：${answer}`
  const footer = '已同步回 Orca · 来自 Discord'
  const selected = card.questions.map((_, index) => {
    return picks.find((pick) => pick.index === index)?.labels ?? []
  })
  const archiveId = writeArchive(state, card.groupId, {
    prompt: card.prompt,
    context: card.context,
    questions: card.questions,
    answer,
    summary,
    footer,
    selected,
    origin: 'discord',
    channel: card.channel,
    message: card.message
  })
  const edit = confirmedEdit(`✅ 已确认 · ${card.prompt}`, summary, footer, archiveId)
  await i.editReply({ ...edit, components: edit.components as never, allowedMentions: quiet })
}
async function choose(account: Account, i: ButtonInteraction) {
  const { state, config } = account.api
  const choice = state.choice(i.customId)
  const target = choice && i.channelId === choice.channel && choice.message === i.message.id
  if (!choice || !target || !owned(account, i) || !config.ownerIds.includes(i.user.id)) {
    await reject(i, 'This decision is not available.')
    return
  }
  await i.deferUpdate()
  try {
    if (await account.inbox.muted(choice.external)) {
      throw new Problem('Thread muted.')
    }
    const accepted = await decide(
      state,
      account.host,
      account.inbox.botId,
      i.customId,
      choice,
      i.message.id
    )
    if (!accepted) {
      await i.followUp({ content: 'Already handled.', flags: MessageFlags.Ephemeral })
      return
    }
    const prompt = choice.prompt || choice.label
    const summary = `**你的选择**：${safeText(choice.label)}`
    const footer = '已同步回 Orca · 来自 Discord'
    const existing = readArchive(state, cardId(choice.groupId))
    const option = { label: choice.label, ...(choice.optionId ? { id: choice.optionId } : {}) }
    const question: ArchiveQuestion = { prompt, options: [option] }
    const archiveId = writeArchive(state, choice.groupId, {
      prompt,
      context: existing?.context ?? '',
      questions: existing?.questions.length ? existing.questions : [question],
      answer: choice.label,
      summary,
      footer,
      selected: [[choice.label]],
      origin: 'discord',
      channel: choice.channel,
      message: choice.message
    })
    await i.editReply({
      ...confirmedEdit(`✅ 已确认 · ${prompt}`, summary, footer, archiveId),
      allowedMentions: quiet
    })
  } catch (e) {
    account.warn('decision', e)
    await i.followUp({ content: 'Check this decision in Orca.', flags: MessageFlags.Ephemeral })
  }
}
