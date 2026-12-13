import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js'
import { Problem, ref, source, type Host } from './config.ts'
import { hash } from './media.ts'
import { quiet, safeText } from './markdown.ts'
import { record, text } from './messages.ts'
import type { State, Choice, Route } from './state.ts'
import type { Discord } from './discord.ts'
export type Option = { label: string; id?: string }
export function optionsOf(value: unknown): Option[] {
  return Array.isArray(value)
    ? value
        .flatMap((raw) => {
          const o = record(raw)
          return text(o.label) ? [{ label: text(o.label), id: text(o.id) || undefined }] : []
        })
        .slice(0, 25)
    : []
}
export function buttons(group: string, choices: Option[]) {
  const entries = choices.map((choice, i) => ({
    id: `orca:${hash(JSON.stringify([group, i, choice])).slice(0, 40)}`,
    choice
  }))
  const rows: ActionRowBuilder<ButtonBuilder>[] = []
  for (let i = 0; i < entries.length; i += 5) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        ...entries
          .slice(i, i + 5)
          .map(({ id, choice }) =>
            new ButtonBuilder()
              .setStyle(ButtonStyle.Secondary)
              .setLabel(safeText(choice.label).slice(0, 80))
              .setCustomId(id)
          )
      )
    )
  }
  return { entries, rows }
}
export type Decision = { uid: string; question: string } | { promptId: string }
export function groupFor(external: string, decision: Decision) {
  return JSON.stringify([external, decision])
}
export async function ask(
  state: State,
  discord: Pick<Discord, 'send'>,
  owners: string[],
  r: Route,
  decision: Decision,
  body: string,
  choices: Option[]
) {
  const groupId = groupFor(r.external, decision)
  if (state.decided(groupId)) {
    return
  }
  const { entries, rows } = buttons(groupId, choices)
  const content = `${owners.map((id) => `<@${id}>`).join(' ')} **Needs you**\n${safeText(body)}`
  const message = await discord.send(r.channel, `ask:${groupId}`, {
    content: content.slice(0, 2000),
    components: rows,
    allowedMentions: { ...quiet, users: owners }
  })
  for (const { id, choice } of entries) {
    state.button(id, {
      ...decision,
      groupId,
      message,
      channel: r.channel,
      external: r.external,
      optionId: choice.id,
      label: choice.label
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
