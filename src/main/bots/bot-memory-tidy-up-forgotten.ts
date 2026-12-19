import { parseBotMemoryFacts } from '../../shared/bot-memory-lines'
import type { BotMemoryHistoryRow } from '../../shared/bots/bot-memory-history'
import { redactSecretLike } from '../../shared/crash-reporting/crash-report-redaction'
import { keyWords, lineWords, wordSimilarity } from './bot-memory-line-words'
import { ownerTypedSegments } from './bot-memory-ops-pilot'
import { READD_GUARD_MS } from './bot-memory-readd-guard'
import { budgetChats, type TidyUpChat } from './bot-memory-tidy-up-chats'

function signature(text: string) {
  const normalized = text.normalize('NFKC').toLowerCase()
  const plain = lineWords(normalized).join(' ') || normalized.trim()
  const words = keyWords(
    plain.replace(/\p{Script=Han}+/gu, (run) => {
      const chars = [...run]
      return ` ${
        chars.length === 1
          ? run
          : chars
              .slice(1)
              .map((char, index) => chars[index] + char)
              .join(' ')
      } `
    })
  )
  const numbers = normalized.match(/\d+/g)?.join(' ') ?? ''
  const negative = /\b(?:no|not|never|don't|avoid|without)\b|不|勿|禁止|别|无需/u.test(normalized)
  return { plain, words, numbers, negative }
}

type Signature = ReturnType<typeof signature>

function containsFact(words: Signature, fact: Signature) {
  if (!words.plain.includes(fact.plain)) {
    return false
  }
  return /\p{Script=Han}/u.test(fact.plain) || ` ${words.plain} `.includes(` ${fact.plain} `)
}

function sameFact(first: Signature, second: Signature): boolean {
  if (first.plain === second.plain) {
    return true
  }
  if (first.numbers !== second.numbers || first.negative !== second.negative) {
    return false
  }
  const size = Math.min(first.words.size, second.words.size)
  if (size < 2) {
    return false
  }
  const similarity = wordSimilarity(first.words, second.words)
  return similarity >= (size >= 5 ? 0.66 : 0.8) || (size >= 3 && similarity >= size / (size + 1))
}

const NOT_A_STATEMENT =
  /[?？]|\b(?:forget|forgot|remove|delete|discard|ignore|hypothetical|if|maybe|whether|quote|quoted|said)\b|忘掉|忘记|删掉|删除|不要记|不再|假如|如果|是否|吗|引用|曾经/iu
const REAFFIRM =
  /^(?:(?:please\s+)?(?:remember|reaffirm|restore)(?:\s+(?:again|that))?\b|(?:请)?(?:重新|再次)?(?:记住|记录|重申))[:：,，\s]*/iu
const REDACTED = /\[redacted(?:-secret|-credential)?\]/i

export function tidyUpForgotten(history: readonly BotMemoryHistoryRow[], now: number) {
  const forgotten = history.flatMap(({ at, by, change }) => {
    if ((by.kind !== 'owner' && by.kind !== 'bot') || at < now - READD_GUARD_MS) {
      return []
    }
    return change.removed.flatMap(({ line }) => {
      const [fact] = parseBotMemoryFacts(redactSecretLike(line))
      if (!fact?.text) {
        return []
      }
      const words = signature(fact.text)
      return [{ ...words, at, secret: REDACTED.test(fact.text) }]
    })
  })
  const restated = new Set<(typeof forgotten)[number]>()
  const references = new Map<string, string>()

  const hide = (text: string): string => {
    const clean = redactSecretLike(text)
    if (!forgotten.length) {
      return clean
    }
    return clean
      .split('\n')
      .map((line) => {
        const words = signature(line)
        return forgotten.some((fact) => containsFact(words, fact) || sameFact(fact, words))
          ? '…'
          : line
      })
      .join('\n')
  }

  function screenChats(chats: readonly TidyUpChat[], pilot: boolean): TidyUpChat[] {
    return budgetChats(chats, pilot).map(({ title, lines }) => ({
      title: title && hide(title),
      lines: lines.map((line) => {
        const question = line.question && hide(line.question)
        let text = hide(line.text)
        if (line.by === 'owner' && line.at !== undefined && forgotten.length && !pilot) {
          const at = line.at
          const segments = ownerTypedSegments(line.text)
          for (const segment of segments) {
            if (NOT_A_STATEMENT.test(segment) || redactSecretLike(segment) !== segment) {
              continue
            }
            const statement = (parseBotMemoryFacts(segment)[0]?.text ?? segment).replace(
              REAFFIRM,
              ''
            )
            const words = signature(statement)
            const matches = forgotten.filter(
              (fact) =>
                sameFact(fact, words) &&
                (fact.plain === words.plain || wordSimilarity(fact.words, words.words) === 1)
            )
            if (!matches.length || matches.some((fact) => fact.secret || at <= fact.at)) {
              continue
            }
            for (const fact of matches) {
              restated.add(fact)
            }
            if (text.includes('…')) {
              const reference = `[restated fact ${references.size + 1}]`
              references.set(reference, statement)
              text = text.replace('…', reference)
            }
          }
        }
        return { ...line, text, question }
      })
    }))
  }

  function blocked(line: string): boolean {
    if (
      redactSecretLike(line) !== line ||
      REDACTED.test(line) ||
      line.includes('[restated fact ')
    ) {
      return true
    }
    const [fact] = parseBotMemoryFacts(line)
    if (!fact || !forgotten.length) {
      return false
    }
    const words = signature(fact.text)
    return forgotten.some(
      (old) =>
        (old.secret || !restated.has(old)) && (sameFact(old, words) || containsFact(words, old))
    )
  }

  function restore(index: string): string {
    return index.replace(
      /^([-*] (?:\d{4}-\d{2}-\d{2} )?)(\[restated fact \d+\])$/gm,
      (line, prefix: string, reference: string) =>
        references.has(reference) ? prefix + references.get(reference) : line
    )
  }
  const hidden = (line: string) => hide(line) !== line
  const visibleMemory = (memory: string) =>
    memory
      .split(/\r?\n/)
      .filter((line) => !hidden(line))
      .join('\n')
  return { hide, screenChats, blocked, restore, hidden, visibleMemory }
}

export type TidyUpForgotten = ReturnType<typeof tidyUpForgotten>
