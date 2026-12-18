import { MessageFlags, type ButtonInteraction, type StringSelectMenuInteraction } from 'discord.js'
import { Problem } from './config.ts'
import { quiet } from './markdown.ts'
import type { Account } from './account.ts'
import type { Choice } from './state.ts'
import {
  cardId,
  cardOf,
  formAnswer,
  formOf,
  pickedLabels,
  readArchive,
  resolvedPicks,
  saveForm
} from './cards.ts'
import type { ArchiveQuestion, Card } from './cards.ts'
import { askView, collapsedEdit, confirmedEdit, expandedEdit, formRows } from './card-view.ts'
import { META_DISCORD, isV2 } from './card-format.ts'
import { askV2, collapsedV2, doneV2, expandedV2 } from './card-v2.ts'
import { writeConfirmation } from './card-done.ts'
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
  if (id.startsWith('orca:opt:')) {
    await pickOption(account, i as ButtonInteraction, id)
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
  const open = flag === '1'
  if (isV2(i.message.flags)) {
    const body = open ? expandedV2(archive) : collapsedV2(archive)
    await i.update({ ...body, allowedMentions: quiet } as never)
    return
  }
  const body = open ? expandedEdit(archive) : collapsedEdit(archive)
  await i.update({ ...body, components: body.components as never, allowedMentions: quiet })
}
async function refreshForm(
  account: Account,
  i: Interaction,
  card: Card,
  form: ReturnType<typeof formOf>
) {
  if (isV2(i.message.flags)) {
    const { mention, prompt, context } = card
    const body = askV2({ mention, prompt, context, card, form, choices: [] }, true)
    if (!body) {
      await reject(i, '选项过长，请在 Orca 确认。')
      return
    }
    await i.update({ ...body, allowedMentions: quiet } as never)
    return
  }
  const view = askView({
    mention: card.mention,
    prompt: card.prompt,
    context: card.context,
    questions: card.questions,
    choices: [],
    form: true
  })
  await i.update({
    ...view,
    components: formRows(card, form) as never,
    allowedMentions: quiet
  })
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
  const form = formOf(state, card.groupId, card.questions)
  const values = (Array.isArray(i.values) ? i.values : []).filter(
    (value): value is string => typeof value === 'string'
  )
  form.picked[String(index)] = question.multi ? values : values.slice(0, 1)
  saveForm(state, card.groupId, form)
  await refreshForm(account, i, card, form)
}
async function pickOption(account: Account, i: ButtonInteraction, id: string) {
  const { state } = account.api
  const [, , cardKey, indexText, optionText] = id.split(':')
  const card = cardKey ? cardOf(state, cardKey) : null
  const index = Number(indexText)
  const optionIndex = Number(optionText)
  const question = card?.questions[index]
  const validOption =
    !!question &&
    Number.isInteger(optionIndex) &&
    optionIndex >= 0 &&
    optionIndex < question.options.length
  const target = card && i.channelId === card.channel && i.message.id === card.message
  if (!card || !question || !validOption || !target || !owned(account, i)) {
    await reject(i, 'This decision is not available.')
    return
  }
  if (state.decided(card.groupId)) {
    await reject(i, 'Already handled.')
    return
  }
  const form = formOf(state, card.groupId, card.questions)
  const key = String(index)
  const token = String(optionIndex)
  if (question.multi) {
    const current = new Set(resolvedPicks(question, index, form, false))
    if (current.has(token)) {
      current.delete(token)
    } else {
      current.add(token)
    }
    form.picked[key] = [...current].sort((a, b) => Number(a) - Number(b))
  } else {
    form.picked[key] = [token]
  }
  saveForm(state, card.groupId, form)
  await refreshForm(account, i, card, form)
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
  const summary = ''
  const footer = META_DISCORD
  const selected = card.questions.map((_, index) => {
    return picks.find((pick) => pick.index === index)?.labels ?? []
  })
  const archiveId = writeConfirmation(state, card.groupId, {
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
  const done = { prompt: card.prompt, answer, origin: 'discord' as const, summary }
  const edit = isV2(i.message.flags) ? doneV2(done, archiveId) : confirmedEdit(done, archiveId)
  await i.editReply({ ...edit, allowedMentions: quiet } as never)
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
    const summary = ''
    const footer = META_DISCORD
    const existing = readArchive(state, cardId(choice.groupId))
    const option = { label: choice.label, ...(choice.optionId ? { id: choice.optionId } : {}) }
    const question: ArchiveQuestion = { prompt, options: [option] }
    const archiveId = writeConfirmation(state, choice.groupId, {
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
    const done = { prompt, answer: choice.label, origin: 'discord' as const, summary }
    const edit = isV2(i.message.flags) ? doneV2(done, archiveId) : confirmedEdit(done, archiveId)
    await i.editReply({ ...edit, allowedMentions: quiet } as never)
  } catch (e) {
    account.warn('decision', e)
    await i.followUp({ content: 'Check this decision in Orca.', flags: MessageFlags.Ephemeral })
  }
}
