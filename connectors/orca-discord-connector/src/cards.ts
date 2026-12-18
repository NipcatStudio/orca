import { hash } from './media.ts'
import { clipText, safeText } from './markdown.ts'
import { record, text } from './messages.ts'
import type { State, Archive } from './state.ts'
export type Option = { label: string; id?: string; detail?: string; recommended?: boolean }
export type AskQuestion = { prompt: string; options: Option[]; multi?: boolean }
export type AskDetails = { prompt?: string; context?: string; questions?: AskQuestion[] }
export type ArchiveQuestion = { prompt: string; options: Option[]; multi?: boolean }
type ArchiveCore = { prompt: string; context: string; answer: string }
type ArchiveMeta = { id: string; groupId: string; channel: string; message: string }
type ArchiveCard = { summary: string; footer: string; selected: string[][] }
type ArchiveState = { questions: ArchiveQuestion[]; origin: 'discord' | 'orca' }
export type CardArchive = ArchiveCore & ArchiveMeta & ArchiveCard & ArchiveState
export type Decision = { uid: string; question: string } | { promptId: string }
type CardBase = { groupId: string; external: string; channel: string; message: string }
type CardContent = { prompt: string; context: string; mention: string }
export type Card = CardBase & CardContent & { decision: Decision; questions: ArchiveQuestion[] }
export type FormState = { picked: Record<string, string[]>; defaults: Record<string, string[]> }
export const oneLine = (value: string) => safeText(value).replace(/\s+/g, ' ').trim()
export const arrayOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
export function stringList(value: unknown) {
  return arrayOf(value).filter((v): v is string => typeof v === 'string')
}
export function optionsOf(value: unknown): Option[] {
  const list: Option[] = []
  for (const raw of arrayOf(value).slice(0, 25)) {
    const o = record(raw)
    const label = text(o.label)
    if (!label) {
      continue
    }
    const option: Option = { label }
    const id = text(o.id)
    const detail = text(o.detail).trim()
    if (id) {
      option.id = id
    }
    if (detail) {
      option.detail = detail
    }
    if (o.recommended === true) {
      option.recommended = true
    }
    list.push(option)
  }
  return list
}
export function questionOf(raw: unknown): AskQuestion | null {
  const q = record(raw)
  const prompt = text(q.prompt).trim()
  const options = optionsOf(q.options)
  if (!prompt && !options.length) {
    return null
  }
  if (typeof q.recommended === 'number' && options[q.recommended]) {
    options[q.recommended] = { ...options[q.recommended], recommended: true }
  }
  return { prompt, options, ...(q.multi === true ? { multi: true } : {}) }
}
export function questionsOf(value: unknown): AskQuestion[] {
  return arrayOf(value)
    .map(questionOf)
    .filter((q): q is AskQuestion => !!q)
}
export function archiveQuestion({ prompt, options, multi }: AskQuestion): ArchiveQuestion {
  return { prompt, options, ...(multi ? { multi: true } : {}) }
}
export function cleanContext(raw: string, questions: AskQuestion[]) {
  const heads = new Set(questions.map((q) => q.prompt.trim()).filter(Boolean))
  if (!heads.size) {
    return raw.trim()
  }
  const isHead = (line: string) => heads.has(line) || heads.has(line.replace(/^\d+\.\s+/, ''))
  const isOption = (line: string) => /^[-*+]\s+/.test(line)
  const blocks = raw.split(/\n\s*\n/)
  while (blocks.length > 0) {
    const lines = (blocks.at(-1) ?? '').split('\n').map((line) => line.trim())
    const system = lines.some(isHead) && lines.every((l) => !l || isHead(l) || isOption(l))
    if (!system) {
      break
    }
    blocks.pop()
  }
  return blocks.join('\n\n').trim()
}
export function askPrompt(
  questions: Pick<AskQuestion, 'prompt'>[],
  fallback: string,
  context: string,
  itemTitle = ''
) {
  if (questions.length === 1) {
    return questions[0]!.prompt.trim() || fallback.trim() || itemTitle.trim()
  }
  if (questions.length > 1) {
    const firstFallback = plainHead(fallback)
    const firstContext = plainHead(context)
    const firstQuestion = plainHead(questions[0]?.prompt ?? '')
    const repeatsContext = !!firstContext && firstFallback === firstContext
    const repeatsQuestion = !!firstQuestion && firstFallback === firstQuestion
    if (firstFallback && !repeatsContext && !repeatsQuestion) {
      return fallback.trim()
    }
    return plainHead(itemTitle) ? itemTitle.trim() : `共 ${questions.length} 项待拍板`
  }
  return fallback.trim() || itemTitle.trim()
}
export const cardId = (group: string) => hash(group).slice(0, 24)
export const cardTitle = (prompt: string) =>
  clipText(oneLine(plainHead(prompt)) || '需要你拍板', 60)
function archiveOf(raw: Archive): CardArchive {
  return {
    id: raw.id,
    groupId: raw.groupId,
    prompt: text(raw.prompt) || '决策',
    context: text(raw.context),
    questions: questionsOf(raw.questions)
      .filter((q) => q.options.length > 0)
      .map(archiveQuestion),
    answer: text(raw.answer),
    summary: text(raw.summary),
    footer: text(raw.footer),
    selected: arrayOf(raw.selected).map(stringList),
    origin: raw.origin === 'orca' ? 'orca' : 'discord',
    channel: text(raw.channel),
    message: text(raw.message)
  }
}
export function writeArchive(
  state: State,
  groupId: string,
  entry: Omit<CardArchive, 'id' | 'groupId'>
) {
  const id = cardId(groupId)
  state.saveArchive(id, groupId, { ...entry })
  return id
}
export function readArchive(state: State, id: string): CardArchive | null {
  const raw = state.getArchive(id)
  if (!raw || !text(raw.channel) || !text(raw.message)) {
    return null
  }
  return archiveOf(raw)
}
export function defaultForm(questions: ArchiveQuestion[]): FormState {
  const defaults: Record<string, string[]> = {}
  questions.forEach((question, index) => {
    const picks = question.options.flatMap((option, at) => (option.recommended ? [String(at)] : []))
    defaults[String(index)] = question.multi ? picks : picks.slice(0, 1)
  })
  return { picked: {}, defaults }
}
export function formOf(state: State, groupId: string, questions: ArchiveQuestion[]): FormState {
  const form = defaultForm(questions)
  const raw = state.get(`form:${groupId}`)
  if (!raw) {
    return form
  }
  try {
    const saved = record(JSON.parse(raw))
    for (const [key, value] of Object.entries(record(saved.picked))) {
      const list = stringList(value)
      if (list.length) {
        form.picked[key] = list
      }
    }
    for (const [key, value] of Object.entries(record(saved.defaults))) {
      const list = stringList(value)
      if (list.length) {
        form.defaults[key] = list
      }
    }
  } catch {
    // A malformed draft falls back to the recommended defaults.
  }
  return form
}
export function saveForm(state: State, groupId: string, form: FormState) {
  state.set(`form:${groupId}`, JSON.stringify(form))
}
export function resolvedPicks(
  question: ArchiveQuestion,
  index: number,
  form: FormState,
  recommendedOnly: boolean
) {
  const defaults = form.defaults[String(index)] ?? []
  if (recommendedOnly) {
    return defaults
  }
  const picked = form.picked[String(index)] ?? []
  return picked.length ? picked : defaults
}
export function pickedLabels(question: ArchiveQuestion, values: string[]) {
  return values
    .map(Number)
    .filter((at) => Number.isInteger(at) && at >= 0 && at < question.options.length)
    .sort((a, b) => a - b)
    .map((at) => safeText(question.options[at]!.label).trim())
    .filter(Boolean)
}
export function plainHead(value: string) {
  const first = value.split('\n').find((line) => line.trim()) ?? ''
  return first
    .replace(/^(#{1,6}|>|[-*+]|\d+[.)])\s+/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/`([^`]*)`/g, '$1')
    .trim()
}
export function formAnswer(
  questions: ArchiveQuestion[],
  picks: { question: ArchiveQuestion; labels: string[] }[]
) {
  const single = questions.length <= 1
  return picks
    .map(({ question, labels }) =>
      single ? labels.join('、') : `${plainHead(question.prompt) || '问题'} → ${labels.join('、')}`
    )
    .join('\n')
}
export function saveCard(state: State, card: Card) {
  state.set(`card:${cardId(card.groupId)}`, JSON.stringify(card))
}
export function cardOf(state: State, id: string): Card | null {
  const raw = state.get(`card:${id}`)
  if (!raw) {
    return null
  }
  let parsed: Record<string, unknown>
  try {
    parsed = record(JSON.parse(raw))
  } catch {
    return null
  }
  const groupId = text(parsed.groupId)
  const channel = text(parsed.channel)
  const message = text(parsed.message)
  const decisionRaw = record(parsed.decision)
  const uid = text(decisionRaw.uid)
  const question = text(decisionRaw.question)
  const promptId = text(decisionRaw.promptId)
  const decision: Decision | null =
    uid && question ? { uid, question } : promptId ? { promptId } : null
  if (!groupId || !channel || !message || !decision) {
    return null
  }
  return {
    groupId,
    decision,
    external: text(parsed.external),
    channel,
    message,
    prompt: text(parsed.prompt),
    context: text(parsed.context),
    mention: text(parsed.mention),
    questions: questionsOf(parsed.questions)
      .filter((q) => q.options.length > 0)
      .map(archiveQuestion)
  }
}
export const groupFor = (external: string, decision: Decision) =>
  JSON.stringify([external, decision])
