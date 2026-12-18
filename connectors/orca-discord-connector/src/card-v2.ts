import { ButtonStyle as BS, ComponentType as CT, SeparatorSpacingSize } from 'discord.js'
import { clipBlock } from './root.ts'
import { arrayOf, cardTitle, type Card, type CardArchive, type FormState } from './cards.ts'
import type { Option } from './cards.ts'
import {
  FOOTER_OVERFLOW,
  FOOTER_REPLY,
  NEUTRAL,
  ORANGE,
  V2,
  contextText,
  flat,
  footerHint,
  longContext,
  optionKey,
  questionHeading,
  choiceLine,
  choiceLines,
  cardText as clipText
} from './card-format.ts'
import { formRows } from './card-view.ts'
import { doneContent, toggleId } from './card-done.ts'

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
  open?: string[]
}

function choiceSection({ id, choice }: AskV2['choices'][number], index: number) {
  const body = choiceLine(choice, index, MAX_TEXT)
  return section(
    body,
    button(`选 ${optionKey(index)}`, id, choice.recommended ? BS.Primary : BS.Secondary)
  )
}

function formBody(
  card: AskV2['card'],
  form: FormState,
  heading: string,
  open: string[] = [],
  textLimit = MAX_TEXT
) {
  const interactiveCount = Math.min(
    4,
    card.questions.filter((question) => question.options.length > 0).length
  )
  const rest = card.questions.slice(interactiveCount)
  const openLines = open.map(flat).filter(Boolean)
  // Exact non-control component count: outer mention+container+head+sep+submit(7) + per-question(text+row+sep) + rest + open.
  const fixedComponents =
    7 +
    interactiveCount * 2 +
    Math.max(0, interactiveCount - 1) +
    (rest.length ? 1 + rest.length : 0) +
    (openLines.length ? 2 : 0)
  const rows = formRows(card, form, {
    preferButtons: true,
    maxControls: Math.max(interactiveCount, MAX_COMPONENTS - fixedComponents)
  }).map((r) => r.toJSON() as unknown as Node)
  const submit = rows.pop()
  const total = card.questions.length
  const asked = card.questions.slice(0, rows.length)
  const perQuestionLimit =
    textLimit < MAX_TEXT && asked.length
      ? Math.max(80, Math.floor(textLimit / asked.length))
      : MAX_TEXT
  const body = asked.flatMap((question, index) => {
    const label = questionHeading(question.prompt, index, total, question.multi, 256)
    const redundant = total === 1 && !question.multi && flat(question.prompt) === heading
    const title = redundant ? '' : `**${label}**`
    const lines = choiceLines(question.options, Math.max(40, perQuestionLimit - title.length - 1))
    const block = [title, lines].filter(Boolean).join('\n') || `**${label}**`
    return [...(index > 0 ? [separator(true)] : []), text(block), rows[index]!]
  })
  if (rest.length) {
    body.push(separator(true))
    for (const [offset, question] of rest.entries()) {
      const label = questionHeading(
        question.prompt,
        rows.length + offset,
        total,
        question.multi,
        256
      )
      const lines = choiceLines(question.options, textLimit < MAX_TEXT ? 240 : 600)
      body.push(
        text(
          clipText(
            [`**${label}**`, lines, '-# 请直接回复本帖回答此题'].filter(Boolean).join('\n'),
            900
          )
        )
      )
    }
  }
  if (openLines.length) {
    body.push(separator(true))
    body.push(
      text(clipText(`**请直接回复**\n${openLines.map((line) => `· ${line}`).join('\n')}`, 600))
    )
  }
  return submit ? [...body, separator(true), submit] : body
}

// Returns null when the card has no interactive part or breaks the budget, so callers send classic.
export function askV2(input: AskV2, updating = false): V2Payload | null {
  const context = input.context.trim()
  const long = longContext(context)
  const inline = context && !long ? clipText(contextText(context), 1200) : ''
  const askedCount = input.card.questions.length
  const multiQuestion = !!input.form && askedCount > 1
  const rawTitle = cardTitle(input.prompt)
  const heading =
    multiQuestion && (!input.prompt.trim() || rawTitle === '需要你拍板')
      ? `共 ${askedCount} 项待拍板`
      : rawTitle
  const hint = footerHint(long, askedCount > 4 ? FOOTER_OVERFLOW : FOOTER_REPLY)
  const head = [`### ${heading}`, inline, `-# ${hint}`].filter(Boolean).join('\n')
  const open = input.open ?? []
  const body = input.form
    ? formBody(input.card, input.form, heading, open)
    : input.choices.flatMap((entry, index) => [
        ...(index ? [separator(false)] : []),
        choiceSection(entry, index)
      ])
  if (!body.length) {
    return null
  }
  const mentionCount =
    multiQuestion && !heading.startsWith(`共 ${askedCount}`) ? ` · 共 ${askedCount} 题` : ''
  const mentionLine = `${input.mention} 需要你拍板${mentionCount}`.trim()
  const build = (parts: Node[]) => [
    text(mentionLine),
    container([text(head), separator(true), ...parts], ORANGE)
  ]
  let components = build(body)
  // A pre-upgrade V2 menu can only be edited as V2; proportionally bound option lines when editing.
  if (!fits(components) && updating && input.form) {
    const room = Math.max(200, MAX_TEXT - mentionLine.length - head.length - 120)
    components = build(formBody(input.card, input.form, heading, open, room))
  }
  return fits(components) ? { flags: V2, components } : null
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
  const total = archive.questions.length
  const blocks = [
    context,
    ...archive.questions.slice(0, 10).map((question, index) => {
      const head = `**${questionHeading(question.prompt || archive.prompt, index, total, question.multi, 256)}**`
      const lines = choiceLines(
        question.options,
        1000 - head.length - 1,
        arrayOf(archive.selected[index]).map(String)
      )
      return `${head}\n${lines || '（无选项）'}`
    })
  ].filter(Boolean)
  const build = (parts: string[]) => [
    container(
      [
        text(doneContent(archive)),
        separator(true),
        ...(parts.length ? parts : [clipText(flat(archive.prompt), 600)]).flatMap((part, index) => [
          ...(index > 0 ? [separator(false)] : []),
          text(part)
        ]),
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
