import {
  ActionRowBuilder as AR,
  ButtonBuilder as BB,
  ButtonStyle as BS,
  MessageFlags
} from 'discord.js'
import { Problem, ref, source, type Host } from './config.ts'
import { hash } from './media.ts'
import { outgoing, quiet } from './markdown.ts'
import type { State, Choice, Route } from './state.ts'
import type { Discord } from './discord.ts'
import { archiveQuestion, askPrompt, cleanContext, defaultForm, saveCard } from './cards.ts'
import type { AskDetails, Decision, Option } from './cards.ts'
import { buttonLabels, contextText, longContext } from './card-format.ts'
import { askView, formRows } from './card-view.ts'
import { askV2, rejectedV2 } from './card-v2.ts'
import { groupFor, saveForm, writeArchive } from './cards.ts'
export * from './cards.ts'
export * from './card-orca.ts'
export * from './card-view.ts'
export * from './card-v2.ts'
type Sender = Pick<Discord, 'send'> & Partial<Pick<Discord, 'config' | 'onWarn' | 'channelsFor'>>
export function buttons(group: string, choices: Option[]) {
  const entries = choices.map((choice, i) => ({
    id: `orca:${hash(JSON.stringify([group, i, choice])).slice(0, 40)}`,
    choice
  }))
  const row = new AR<BB>()
  const labels = buttonLabels(choices)
  entries.forEach(({ id, choice }, index) => {
    const style = choice.recommended ? BS.Primary : BS.Secondary
    row.addComponents(new BB().setStyle(style).setLabel(labels[index]!).setCustomId(id))
  })
  return { entries, rows: entries.length ? [row] : [] }
}
export async function ask(
  state: State,
  discord: Sender,
  owners: string[],
  r: Route,
  decision: Decision,
  body: string,
  choices: Option[],
  details?: AskDetails
) {
  const groupId = groupFor(r.external, decision)
  if (state.decided(groupId)) {
    return
  }
  const questions = details?.questions?.length ? details.questions : []
  const context = cleanContext(details?.context ?? (questions.length ? '' : body), questions)
  const prompt =
    (details?.prompt?.trim() || askPrompt(questions, body, context, '')).trim() || '需要你拍板'
  const single = questions.length === 1 ? questions[0] : undefined
  const options = choices.length ? choices : (single?.options ?? [])
  const direct = !!single && !single.multi && options.length > 0 && options.length <= 5
  const buttonChoices = direct ? options : []
  const form = !direct && questions.some((question) => question.options.length > 0)
  const mention = owners.map((id) => `<@${id}>`).join(' ')
  const built = direct ? buttons(groupId, buttonChoices) : { entries: [], rows: [] }
  const asked = questions.filter((q) => q.options.length > 0).map(archiveQuestion)
  const open = questions.filter((q) => !q.options.length && q.prompt.trim()).map((q) => q.prompt)
  const card = {
    groupId,
    decision,
    external: r.external,
    channel: r.channel,
    message: '',
    prompt,
    context,
    questions: asked,
    mention
  }
  const formState = defaultForm(asked)
  const view = askView({
    mention,
    prompt,
    context,
    questions,
    choices: buttonChoices,
    form
  })
  if (longContext(context)) {
    const silent = MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications
    for (const [index, part] of outgoing(
      contextText(context),
      [],
      discord.channelsFor?.(r.channel)
    ).entries()) {
      await discord.send(r.channel, `askctx:${groupId}:${index}`, { ...part, flags: silent })
    }
  }
  const components = form ? formRows(card, formState) : built.rows
  const classic = {
    ...view,
    components: components as never,
    allowedMentions: { ...quiet, users: owners }
  }
  const modern =
    discord.config?.cardStyle !== 'classic'
      ? askV2({
          mention,
          prompt,
          context,
          card,
          form: form ? formState : null,
          choices: built.entries,
          open
        })
      : null
  let message: string
  try {
    message = await discord.send(r.channel, `ask:${groupId}`, {
      ...(modern ?? classic),
      allowedMentions: classic.allowedMentions
    } as never)
  } catch (e) {
    if (!modern || !rejectedV2(e)) {
      throw e
    }
    discord.onWarn?.('card v2 fallback', e)
    message = await discord.send(r.channel, `ask:${groupId}`, classic)
  }
  state.set(`askPrompt:${groupId}`, prompt)
  saveCard(state, { ...card, message })
  saveForm(state, groupId, formState)
  writeArchive(state, groupId, {
    prompt,
    context,
    questions: asked,
    answer: '',
    summary: '',
    footer: '',
    selected: [],
    origin: 'discord',
    channel: r.channel,
    message
  })
  for (const { id, choice } of built.entries) {
    state.button(id, {
      ...decision,
      groupId,
      message,
      channel: r.channel,
      external: r.external,
      optionId: choice.id,
      label: choice.label,
      prompt
    })
  }
}
export async function decide(
  state: State,
  host: Host,
  botId: string,
  id: string,
  choice: Choice,
  message: string
) {
  if (choice.message !== message || !state.claim(choice.groupId, id)) {
    return false
  }
  try {
    if (choice.uid) {
      const { item } = await host.call('channel.botItems.get', { itemUid: choice.uid })
      if (
        item?.ownerBotId !== botId ||
        item.status !== 'needs_you' ||
        String(item.questionEvent) !== choice.question
      ) {
        throw new Problem('This decision is no longer open.')
      }
      await host.call('channel.botItems.comment', {
        botId,
        itemUid: choice.uid,
        text: choice.label,
        questionId: `e${choice.question}`,
        requestId: ref(message)
      })
    } else if (choice.promptId && choice.optionId) {
      const result = await host.call('channel.seam.answerPrompt', {
        source,
        externalId: choice.external,
        promptId: choice.promptId,
        optionId: choice.optionId
      })
      if (result.outcome === 'refused') {
        throw new Problem('This prompt was refused.')
      }
    } else {
      throw new Problem('Missing option.')
    }
    return true
  } catch (e) {
    state.release(choice.groupId)
    throw e
  }
}
