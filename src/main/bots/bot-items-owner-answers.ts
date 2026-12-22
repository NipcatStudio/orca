import {
  botItemAnswer,
  botItemNamedAnswers,
  botItemWordsBesideAnswers
} from '#shared/bots/items/bot-item-answer-lines'
import { botItemPickedReplies, botItemQuestionShape } from '#shared/bots/items/bot-item-ask'

type Pair = { question: string; answer: string }
export type BotItemOwnerAnswer = { title: string; at: number; pairs: Pair[] }

export function ownerAnswersFromRows(
  rows: readonly { title: string; at: number; question: unknown; reply: unknown }[],
  limit: number
): BotItemOwnerAnswer[] {
  const answers: BotItemOwnerAnswer[] = []
  for (const { question, reply, title, at } of rows) {
    if (!question || typeof question !== 'object' || !reply || typeof reply !== 'object') {
      continue
    }
    const shape = botItemQuestionShape({ ...question })
    const words = 'text' in reply && typeof reply.text === 'string' ? reply.text.trim() : ''
    const pairs: Pair[] = []
    const named = botItemNamedAnswers(shape, words)
    const answered = shape.decisions.map(() => false)
    const picks = botItemPickedReplies(shape, { ...reply })
    for (const [index, decision] of shape.decisions.entries()) {
      const answer = botItemAnswer(shape, index, { ...reply })
      if (!answer || (shape.decisions.length > 1 && !named[index] && !answer.picked)) {
        continue
      }
      answered[index] = true
      const selected = picks[index]?.length
        ? picks[index]
        : botItemPickedReplies({ body: '', decisions: [decision] }, { text: answer.words })[0]
      pairs.push({
        question: [shape.body, decision.question].filter(Boolean).join('\n'),
        answer: selected?.length
          ? selected.map(({ label, detail }) => (detail ? `${label}: ${detail}` : label)).join(', ')
          : answer.words
      })
    }
    const extra = pairs.length ? botItemWordsBesideAnswers(shape, words, answered) : words
    const whole = [shape.body, ...shape.decisions.map((decision) => decision.question)]
      .filter(Boolean)
      .join('\n')
    if (whole && extra) {
      pairs.push({ question: whole, answer: extra })
    }
    if (pairs.length) {
      answers.push({ title, at, pairs })
    }
  }
  return answers.slice(0, limit)
}
