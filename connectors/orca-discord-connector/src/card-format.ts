import {
  ButtonBuilder as BB,
  ButtonStyle as BS,
  ActionRowBuilder as AR,
  MessageFlags
} from 'discord.js'
import { safeText } from './markdown.ts'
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

// Bound UTF-16 as well as character count without splitting surrogate pairs.
export function cardText(value: string, limit: number) {
  if (value.length <= limit) {
    return value
  }
  if (limit < 1) {
    return ''
  }
  return `${value.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, '')}…`
}

function optionLabel(option: Option, index: number) {
  return flat(option.label) || `选项 ${index + 1}`
}

export function buttonLabels(choices: Option[]) {
  const names = choices.map(optionLabel)
  const compact = names.some(
    (name) =>
      Array.from(name).reduce((width, char) => width + (char.charCodeAt(0) < 128 ? 1 : 2), 0) > 20
  )
  return names.map((name, i) => {
    const label = compact ? `选 ${i + 1}` : `${i + 1}. ${name}`
    return choices[i]?.recommended ? `${label}（推荐）` : label
  })
}

export function choiceLine(option: Option, index: number, limit: number, picked = false) {
  const prefix = `**${index + 1}.** ${picked ? '✓ ' : ''}`
  const suffix = option.recommended ? ' · `推荐`' : ''
  const detail = flat(option.detail ?? '')
  const label = optionLabel(option, index)
  const body = detail ? `${label} — ${detail}` : label
  return `${prefix}${cardText(body, limit - prefix.length - suffix.length)}${suffix}`
}

export function choiceLines(choices: Option[], limit: number, selected: string[] = []) {
  const picked = new Set(selected.map(flat))
  const render = (width: number) =>
    choices
      .map((option, index) => choiceLine(option, index, width, picked.has(flat(option.label))))
      .join('\n\n')
  const full = render(limit)
  return full.length <= limit ? full : render(Math.floor((limit + 2) / choices.length) - 2)
}

export function fitFields(fields: Field[], remaining: number) {
  const result: Field[] = []
  for (const field of fields) {
    const size = field.name.length + field.value.length
    if (size > remaining - 32) {
      result.push({ name: '其余问题', value: '请在 Orca 查看完整选项', inline: false })
      break
    }
    result.push(field)
    remaining -= size
  }
  return result
}

export function toggleRow(archiveId: string, expanded: boolean) {
  const button = new BB()
    .setStyle(BS.Secondary)
    .setLabel(expanded ? '收起' : '原问题')
    .setCustomId(`orca:exp:${archiveId}:${expanded ? 0 : 1}`)
  return new AR<BB>().addComponents(button)
}
