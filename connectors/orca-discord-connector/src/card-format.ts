import { clipText, safeText } from './markdown.ts'
import type { Option } from './cards.ts'

export const ORANGE = 0xf97316
export const GREEN = 0x22c55e
export const FOOTER_BUTTON = '点按钮确认，或直接回复'
export const FOOTER_FORM = '下拉可切换，点按钮提交或直接回复'
export const FOOTER_REPLY = '请在本帖回复你的决定，或到 Orca 确认'
export type Field = { name: string; value: string; inline: boolean }

export function compactLines(options: Option[], withDetail: boolean) {
  return options
    .map((option) => {
      const detail = withDetail && option.detail ? ` — ${safeText(option.detail).trim()}` : ''
      const icon = option.recommended ? '⭐' : '·'
      return clipText(`${icon} ${safeText(option.label).trim()}${detail}`, 90)
    })
    .join('\n')
}

export function archiveOptionLines(options: Option[], selected: string[]) {
  return options
    .map((option) => {
      const label = safeText(option.label).trim()
      const detail = option.detail ? ` — ${safeText(option.detail).trim()}` : ''
      const picked = selected.some((value) => safeText(value).trim() === label)
      const star = option.recommended ? '⭐ ' : ''
      const mark = picked ? '✅' : '·'
      return clipText(`${mark} ${star}${label}${detail}${picked ? '（已选）' : ''}`, 90)
    })
    .join('\n')
}

export function buttonLabel(choice: Option, index: number) {
  return clipText(safeText(`${choice.recommended ? '⭐ ' : ''}${index + 1}. ${choice.label}`), 80)
}

export function buttonTruncated(choices: Option[]) {
  return choices.some(
    (choice, index) =>
      Array.from(safeText(`${choice.recommended ? '⭐ ' : ''}${index + 1}. ${choice.label}`))
        .length > 80
  )
}
