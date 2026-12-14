import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js'
import { Problem, ref, source, type Host } from './config.ts'
import { hash } from './media.ts'
import { clipText, normalizeEmbedText, quiet, safeText } from './markdown.ts'
import { record, text } from './messages.ts'
import type { State, Choice, Route } from './state.ts'
import type { Discord } from './discord.ts'
export type Option = { label: string; id?: string; detail?: string; recommended?: boolean }
export type AskQuestion = { prompt: string; options: Option[]; multi?: boolean }
export type AskDetails = { prompt?: string; context?: string; questions?: AskQuestion[] }
export function optionsOf(value: unknown): Option[] {
  return Array.isArray(value)
    ? value
        .flatMap((raw) => {
          const o = record(raw)
          const label = text(o.label)
          if (!label) {
            return []
          }
          const detail = text(o.detail).trim()
          return [
            {
              label,
              ...(text(o.id) ? { id: text(o.id) } : {}),
              ...(detail ? { detail } : {}),
              ...(o.recommended === true ? { recommended: true } : {})
            }
          ]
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
  for (let start = 0; start < entries.length; start += 5) {
    const row = new ActionRowBuilder<ButtonBuilder>()
    entries.slice(start, start + 5).forEach(({ id, choice }, offset) => {
      const index = start + offset
      const label = `${choice.recommended ? '⭐ ' : ''}${index + 1}. ${choice.label}`
      row.addComponents(
        new ButtonBuilder()
          .setStyle(choice.recommended ? ButtonStyle.Primary : ButtonStyle.Secondary)
          .setLabel(clipText(safeText(label), 80))
          .setCustomId(id)
      )
    })
    rows.push(row)
  }
  return { entries, rows }
}
export function confirmedCard(title: string, description: string, footer: string) {
  return {
    title: clipText(safeText(title).replace(/\s+/g, ' ').trim(), 256),
    color: 0x22c55e,
    description: clipText(safeText(description), 4096),
    footer: { text: footer }
  }
}
export function confirmedEdit(title: string, description: string, footer: string) {
  return { content: '', embeds: [confirmedCard(title, description, footer)], components: [] }
}
export function orcaConfirmedEdit(prompt: string, reply?: string) {
  const description = reply
    ? `**主人在 Orca 回复**：${clipText(safeText(reply).replace(/\s+/g, ' ').trim(), 500)}`
    : '已在 Orca 完成确认。'
  return confirmedEdit(`✅ 已在 Orca 确认 · ${prompt}`, description, '双向已同步 · 来自 Orca')
}
function optionLines(options: Option[]) {
  return options
    .map((option, i) => {
      const label = safeText(option.label).trim()
      const detail = option.detail ? ` — ${safeText(option.detail).trim()}` : ''
      return `**${i + 1}.** ${label}${detail}${option.recommended ? ' ⭐ 推荐' : ''}`
    })
    .join('\n')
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
  choices: Option[],
  details?: AskDetails
) {
  const groupId = groupFor(r.external, decision)
  if (state.decided(groupId)) {
    return
  }
  const questions = details?.questions?.length ? details.questions : []
  const multiple = questions.length > 1
  const prompt =
    (
      details?.prompt ||
      questions[0]?.prompt ||
      body.split('\n').find((line) => line.trim()) ||
      body
    ).trim() || '需要你拍板'
  const title = clipText(safeText(prompt).replace(/\s+/g, ' ').trim() || '需要你拍板', 256)
  const context = details?.context ?? (questions.length ? '' : body)
  const mention = `${owners.map((id) => `<@${id}>`).join(' ')} 🟠 ● **待你决定**`.trim()
  const built = multiple ? { entries: [], rows: [] } : buttons(groupId, choices)
  const { entries, rows } = built
  const hasButtons = rows.length > 0
  const embeds = multiple
    ? questions.slice(0, 10).map((question, index) => {
        const parts = [
          index === 0 ? normalizeEmbedText(context, 2400) : '',
          question.multi ? '（可多选）' : '',
          optionLines(question.options)
        ].filter(Boolean)
        return {
          title: clipText(
            safeText(`问题 ${index + 1}/${questions.length}：${question.prompt || prompt}`).replace(
              /\s+/g,
              ' '
            ),
            256
          ),
          color: 0xf97316,
          description: clipText(parts.join('\n\n') || '请选择你的决定', 4096),
          footer: { text: '请在本帖逐题回复，或到 Orca 确认' }
        }
      })
    : [
        {
          title,
          color: 0xf97316,
          description: clipText(
            [
              normalizeEmbedText(context, 2400),
              questions[0]?.multi ? '（可多选）' : '',
              optionLines(questions[0]?.options ?? choices)
            ]
              .filter(Boolean)
              .join('\n\n') ||
              normalizeEmbedText(body, 2400) ||
              '请选择你的决定',
            4096
          ),
          footer: {
            text: hasButtons
              ? '点击下方按钮直接确认，或直接在本帖回复自定义意见'
              : '请在本帖回复你的决定，或到 Orca 确认'
          }
        }
      ]
  const message = await discord.send(r.channel, `ask:${groupId}`, {
    content: mention,
    embeds,
    components: rows,
    allowedMentions: { ...quiet, users: owners }
  })
  state.set(`askPrompt:${groupId}`, prompt)
  for (const { id, choice } of entries) {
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
