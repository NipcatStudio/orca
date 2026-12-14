import {
  ButtonBuilder as BB,
  ButtonStyle as BS,
  ActionRowBuilder as AR,
  MessageFlags
} from 'discord.js'
import { clipText, safeText } from './markdown.ts'
import { tidyMarkdown } from './root.ts'
import type { Option } from './cards.ts'

export const ORANGE = 0xf97316
export const NEUTRAL = 0x4e5058
export const FOOTER_REPLY = '也可以直接回复本帖'
export const META_DISCORD = '在 Discord 选择 · 已同步回 Orca'
export const META_ORCA = '在 Orca 确认'
export const META_ORCA_ECHO = '在 Orca 确认 · 回复见上条'
export type Field = { name: string; value: string; inline: boolean }
export const V2 = MessageFlags.IsComponentsV2

// Accepts a discord.js flags bitfield or raw API flags; a V2 card can never be edited as classic.
export function isV2(flags: unknown) {
  const bits = flags as { has?: (bit: number) => boolean } | number | null | undefined
  if (typeof bits === 'number') {
    return (bits & V2) !== 0
  }
  return typeof bits?.has === 'function' && bits.has(V2)
}

export const flat = (value: string) => safeText(value).replace(/\s+/g, ' ').trim()

// Long or multi-paragraph background goes out as its own text message before the card.
export function longContext(context: string) {
  const text = context.trim()
  return Array.from(text).length > 280 || /\n\s*\n/.test(text)
}

export function contextText(context: string) {
  return tidyMarkdown(context)
}

export function optionLabel(option: Option, index: number) {
  return clipText(flat(option.label) || `选项 ${index + 1}`, 100)
}

export function buttonLabel(choice: Option) {
  return clipText(flat(choice.label), 80)
}

export function plainChoices(choices: Option[]) {
  return (
    choices.length <= 5 && choices.every((c) => !c.detail && Array.from(flat(c.label)).length <= 20)
  )
}

export function choiceLines(choices: Option[]) {
  return choices
    .map((c) => {
      const detail = c.detail ? ` — ${flat(c.detail)}` : ''
      return clipText(`**${flat(c.label)}**${detail}`, 120)
    })
    .join('\n')
}

export function recommendedOf(options: Option[]) {
  return options.filter((o) => o.recommended).map((o) => flat(o.label))
}

export function toggleRow(archiveId: string, expanded: boolean) {
  const button = new BB()
    .setStyle(BS.Secondary)
    .setLabel(expanded ? '收起' : '原问题')
    .setCustomId(`orca:exp:${archiveId}:${expanded ? 0 : 1}`)
  return new AR<BB>().addComponents(button)
}
