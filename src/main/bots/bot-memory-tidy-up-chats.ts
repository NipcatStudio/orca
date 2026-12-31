import { journalRowReplyText } from '#shared/agent-session/view/messages/antigravity-invented-user-turn'
import { messageWords } from '#shared/agent-session/lifecycle/stopping/agent-session-stopped-history'
import { nativeChatProseToMarkdown } from '#shared/native-chat/transcript/row-content/native-chat-prose'
import type { NativeChatTurnJournal } from '#shared/native-chat/transcript/turns/native-chat-turn-membership'
import {
  sliceAtCodeUnitLimit,
  sliceTailAtCodeUnitLimit
} from '#shared/text/surrogate-safe-text-slice'
import type { BotItemOwnerAnswer } from './bot-items-owner-answers'
import { ownerTypedSegments } from './soul-memory/bot-memory-ops-pilot'
import { botGroupTurnWords } from './groups/bot-group-turn-words'
import { isUntaggedUserMessage, ownerOnlyTurns } from './turns/bot-turn-rows'

export const TIDY_UP_CHATS = { max: 20, chars: 4_000, total: 40_000 } as const
type ChatLine = { by: 'owner' | 'bot'; text: string; at?: number; question?: string }
export type TidyUpChat = { title: string | null; lines: ChatLine[] }

const CONFIRMATION =
  /^(?:要|不要|不用|不行|算了|改|干|好[的啊吧]?|行[的吧]?|可以的?|[是对][的啊]?|没问题|嗯+|收到|批准|同意|确认|选项\s*\d+|ok(?:ay)?|yes|yep|sure|no|nope|lgtm)[\s!.。！]*$/iu
const FAKE_CARD =
  /^(?:\[?\s*(?:orca:\s*)?(?:card-answer|needs you\s*:|owner answer:)|\{\s*"(?:origin|kind)"\s*:\s*"card-answer")/iu

type ChatJournal = Pick<NativeChatTurnJournal, 'items' | 'submissions'>

export function ownerChatLines(journal: ChatJournal, since: number): ChatLine[] {
  return timedOwnerChatLines(journal, since).map(({ by, text }) => ({ by, text }))
}

export function timedOwnerChatLines(
  journal: ChatJournal,
  since: number,
  readAt = Infinity
): ChatLine[] {
  const ownerTurns = ownerOnlyTurns(journal)
  const lines: ChatLine[] = []
  let context = false
  for (const { itemId, body, observedAt, turnScope } of journal.items) {
    if (body.kind !== 'message' || observedAt < since || observedAt > readAt) {
      continue
    }
    const owner = isUntaggedUserMessage(body)
    const turn = turnScope?.kind === 'turn' ? turnScope.turnItemId : null
    const reply = body.role === 'assistant' && turn !== null && ownerTurns.has(turn)
    const prose =
      owner && body.quoted?.length
        ? body.quoted.reduceRight(
            (words, [start, end]) => `${words.slice(0, start)}\n${words.slice(end)}`,
            messageWords(body)
          )
        : nativeChatProseToMarkdown(body.blocks)
    const text = journalRowReplyText(itemId, body.role, prose).trim()
    if (text && owner && !FAKE_CARD.test(text) && (context || !CONFIRMATION.test(text))) {
      lines.push({ by: 'owner', text: botGroupTurnWords(text), at: observedAt })
    } else if (text && reply) {
      lines.push({ by: 'bot', text, at: observedAt })
    }
    if (body.role === 'user' || body.role === 'assistant') {
      context = reply && text !== ''
    }
  }
  return lines
}

export function withOwnerAnswers(
  chats: TidyUpChat[],
  answers: BotItemOwnerAnswer[],
  since: number
): TidyUpChat[] {
  const decisions = answers
    .filter(({ at }) => at >= since)
    .map(({ title, pairs, at }): TidyUpChat => ({
      title,
      lines: pairs.map(({ question, answer }) => ({
        by: 'owner',
        question,
        text: answer,
        at
      }))
    }))
  const newest = (chat: TidyUpChat) =>
    chat.lines.reduce((latest, line) => Math.max(latest, line.at ?? 0), 0)
  return [...decisions, ...chats]
    .sort((first, second) => newest(second) - newest(first))
    .slice(0, TIDY_UP_CHATS.max)
}

const compact = (text: string) => text.replace(/\s+/g, ' ').trim()
const heading = (title: string | null) =>
  `## Chat${title ? ` "${sliceAtCodeUnitLimit(compact(title), 160)}"` : ''}\n`

function rowText(line: ChatLine, pilot: boolean): string {
  if (line.by === 'bot') {
    return `You: ${compact(line.text)}`
  }
  const words = pilot ? ownerTypedSegments(line.text).join('\nOwner: ') : compact(line.text)
  if (!words) {
    return ''
  }
  return line.question
    ? `Needs you: ${compact(sliceTailAtCodeUnitLimit(line.question, 1200))}\nOwner answer: ${words}`
    : `Owner: ${words}`
}

export function budgetChats(
  chats: readonly TidyUpChat[],
  pilot: boolean,
  hideOverflow?: (text: string) => string
): TidyUpChat[] {
  const candidates: {
    title: string | null
    lines: ChatLine[]
    reserved: number
  }[] = []
  let spare: number = TIDY_UP_CHATS.total
  for (const chat of chats.slice(0, TIDY_UP_CHATS.max)) {
    if (spare <= 0) {
      break
    }
    // Even with all the spare room this chat can only show its tail.
    const tail: ChatLine[] = []
    let length = 0
    for (let index = chat.lines.length - 1; index >= 0 && length < spare; index--) {
      const line = chat.lines[index]
      const row = rowText(line, pilot)
      if (!row) {
        continue
      }
      length += row.length + (tail.length ? 1 : 0)
      tail.push(line)
    }
    tail.reverse()
    if (tail[0]?.by === 'owner' && !tail[0].question && CONFIRMATION.test(tail[0].text)) {
      tail.shift()
    }
    if (!tail.length) {
      continue
    }
    const text = tail.map((line) => rowText(line, pilot)).join('\n')
    const reserved = sliceTailAtCodeUnitLimit(text, Math.min(TIDY_UP_CHATS.chars, spare)).length
    spare -= reserved
    candidates.push({ title: chat.title, lines: tail, reserved })
  }
  const kept: TidyUpChat[] = []
  for (const { title, lines: candidateLines, reserved } of candidates) {
    const allowed = reserved + spare
    const lines: ChatLine[] = []
    let used = 0
    for (let index = candidateLines.length - 1; index >= 0 && used < allowed; index--) {
      const line = candidateLines[index]
      const row = rowText(line, pilot)
      const size = row.length + (lines.length ? 1 : 0)
      if (used + size > allowed) {
        if (!line.question && !lines.length && allowed > 0) {
          const safe = hideOverflow?.(line.text) ?? line.text
          const sliced = sliceTailAtCodeUnitLimit(
            safe === line.text ? line.text : compact(safe),
            allowed
          )
          if (sliced) {
            lines.push({ by: line.by, text: sliced })
            used = Math.min(allowed, sliced.length)
          }
        }
        break
      }
      used += size
      lines.push(line)
    }
    lines.reverse()
    if (lines[0]?.by === 'owner' && !lines[0].question && CONFIRMATION.test(lines[0].text)) {
      const removed = lines.shift()
      if (removed) {
        used = Math.max(0, used - rowText(removed, pilot).length - (lines.length ? 1 : 0))
      }
    }
    spare += reserved - used
    if (lines.length) {
      kept.push({ title, lines })
    }
  }
  return kept
}

export function chatsText(chats: readonly TidyUpChat[], pilot = false): string {
  return budgetChats(chats, pilot)
    .map(
      ({ title, lines }) => heading(title) + lines.map((line) => rowText(line, pilot)).join('\n')
    )
    .join('\n\n')
}
