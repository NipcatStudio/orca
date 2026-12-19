import { botItemAnswer, botItemNamedAnswers } from '../../shared/bots/bot-item-answer-lines'
import { botItemQuestionShape } from '../../shared/bots/bot-item-ask'

export type BotItemOwnerAnswer = { title: string; at: number; question: string; answer: string }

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
    if (!shape.decisions.length && shape.body.trim() && words) {
      answers.push({ title, at, question: shape.body, answer: words })
    }
    const named = botItemNamedAnswers(shape, words)
    for (const [index, decision] of shape.decisions.entries()) {
      const answer = botItemAnswer(shape, index, { ...reply })
      if (!answer || (shape.decisions.length > 1 && !named[index] && !answer.picked)) {
        continue
      }
      answers.push({
        title,
        at,
        question: [shape.body, decision.question].filter(Boolean).join('\n'),
        answer: answer.words
      })
    }
  }
  return answers.slice(0, limit)
}
