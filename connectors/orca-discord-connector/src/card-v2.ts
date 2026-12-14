import { ButtonStyle as BS, ComponentType as CT, SeparatorSpacingSize } from 'discord.js'
import { clipText } from './markdown.ts'
import { clipBlock } from './root.ts'
import { arrayOf, cardTitle, type Card, type CardArchive, type FormState } from './cards.ts'
import type { Option } from './cards.ts'
import { FOOTER_REPLY, NEUTRAL, ORANGE, V2, contextText, flat, longContext } from './card-format.ts'
import { formRows } from './card-view.ts'
import { doneContent, optionLines, toggleId } from './card-done.ts'

export const MAX_COMPONENTS = 40
export const MAX_TEXT = 4000
type Node = { type: number; [key: string]: unknown }
export type V2Payload = { flags: typeof V2; components: Node[] }
type Done = Pick<CardArchive, 'prompt' | 'answer' | 'origin' | 'summary'>

const text = (content: string): Node => ({ type: CT.TextDisplay, content })
const separator = (divider = true): Node => ({
  type: CT.Separator,
  divider,
  spacing: SeparatorSpacingSize.Small
})
const button = (label: string, customId: string, style = BS.Secondary): Node => ({
  type: CT.Button,
  style,
  label,
  custom_id: customId
})
const row = (...components: Node[]): Node => ({ type: CT.ActionRow, components })
const section = (content: string, accessory: Node): Node => ({
  type: CT.Section,
  components: [text(content)],
  accessory
})
const container = (components: Node[], accent?: number): Node => ({
  type: CT.Container,
  ...(accent === undefined ? {} : { accent_color: accent }),
  components
})

// Discord counts nested children and accessories toward the 40 component cap.
export function budget(nodes: readonly unknown[]) {
  let count = 0
  let chars = 0
  const walk = (list: unknown) => {
    for (const raw of arrayOf(list)) {
      const node = raw as Partial<Node>
      count++
      if (node.type === CT.TextDisplay) {
        chars += String(node.content ?? '').length
      }
      walk(node.components)
      if (node.accessory) {
        walk([node.accessory])
      }
    }
  }
  walk(nodes)
  return { count, chars }
}

export function fits(nodes: readonly unknown[]) {
  const { count, chars } = budget(nodes)
  return count <= MAX_COMPONENTS && chars <= MAX_TEXT
}

export type AskV2 = {
  mention: string
  prompt: string
  context: string
  card: Pick<Card, 'groupId' | 'questions'>
  form: FormState | null
  choices: { id: string; choice: Option }[]
}

function choiceSection({ id, choice }: AskV2['choices'][number]) {
  const detail = flat(choice.detail ?? '')
  const body = clipText(`**${flat(choice.label)}**${detail ? `\n-# ${detail}` : ''}`, 400)
  return section(body, button('选择', id, choice.recommended ? BS.Primary : BS.Secondary))
}

function formBody(card: AskV2['card'], form: FormState) {
  const rows = formRows(card, form, false).map((r) => r.toJSON() as unknown as Node)
  const submit = rows.pop()
  const asked = card.questions.slice(0, rows.length)
  const body = asked.flatMap((question, index) => [
    text(clipText(`**${flat(question.prompt) || `问题 ${index + 1}`}**`, 300)),
    rows[index]!
  ])
  const rest = card.questions.slice(rows.length)
  if (rest.length) {
    const names = rest.map((q) => flat(q.prompt)).join('；')
    body.push(text(clipText(`-# 其余问题请直接回复本帖：${names}`, 600)))
  }
  return submit ? [...body, separator(false), submit] : body
}

// Returns null when the card has no interactive part or breaks the budget, so callers send classic.
export function askV2(input: AskV2, force = false): V2Payload | null {
  const context = input.context.trim()
  const long = longContext(context)
  const inline = context && !long ? clipText(contextText(context), 1200) : ''
  const hint = long ? `背景见上条 · ${FOOTER_REPLY}` : FOOTER_REPLY
  const head = [`### ${cardTitle(input.prompt)}`, inline, `-# ${hint}`].filter(Boolean).join('\n')
  const body = input.form
    ? formBody(input.card, input.form)
    : input.choices.map((entry) => choiceSection(entry))
  if (!body.length) {
    return null
  }
  const components = [
    text(`${input.mention} 需要你拍板`.trim()),
    container([text(head), separator(), ...body], ORANGE)
  ]
  return force || fits(components) ? { flags: V2, components } : null
}

export function doneV2(archive: Done, archiveId?: string): V2Payload {
  const content = doneContent(archive)
  const inner = archiveId
    ? section(content, button('原问题', `orca:exp:${archiveId}:1`))
    : text(content)
  return { flags: V2, components: [container([inner])] }
}

export const collapsedV2 = (archive: CardArchive) => doneV2(archive, toggleId(archive.id, archive))

export function expandedV2(archive: CardArchive): V2Payload {
  const context = archive.context ? clipBlock(contextText(archive.context), 600, '…') : ''
  const blocks = [
    context,
    ...archive.questions.slice(0, 10).map((question, index) => {
      const lines = optionLines(question.options, arrayOf(archive.selected[index]).map(String))
      const head = `**${index + 1} · ${flat(question.prompt || archive.prompt) || '问题'}**`
      return clipText(`${head}\n${lines || '（无选项）'}`, 1000)
    })
  ].filter(Boolean)
  const build = (parts: string[]) => [
    container(
      [
        text(doneContent(archive)),
        separator(),
        ...(parts.length ? parts : [clipText(flat(archive.prompt), 600)]).map(text),
        row(button('收起', `orca:exp:${archive.id}:0`))
      ],
      NEUTRAL
    )
  ]
  let components = build(blocks)
  while (!fits(components) && blocks.length > 1) {
    blocks.pop()
    components = build([...blocks, '-# 其余原题见 Orca'])
  }
  return { flags: V2, components }
}

// Invalid Form Body / component validation errors mean V2 was rejected, not that the send failed.
export function rejectedV2(e: unknown) {
  const raw = (e ?? {}) as { code?: unknown; status?: unknown }
  return raw.code === 50035 || raw.code === 50006 || raw.status === 400
}
