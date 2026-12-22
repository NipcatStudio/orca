import { parseBotMemoryFacts } from '#shared/bot-memory-lines'
import type { BotMemoryHistoryRow } from '#shared/bots/soul-memory/bot-memory-history'
import { redactSecretLike } from '#shared/crash-reporting/crash-report-redaction'
import { ownerTypedSegments } from './soul-memory/bot-memory-ops-pilot'
import { READD_GUARD_MS } from './soul-memory/bot-memory-readd-guard'
import { budgetChats, type TidyUpChat } from './bot-memory-tidy-up-chats'
import { containsFact, coversContext, sameFact, signature } from './bot-memory-tidy-up-fact-match'

const NOT_A_STATEMENT =
  /[?？]|\b(?:forget|forgot|remove|delete|discard|ignore|hypothetical|if|maybe|whether|quote|quoted|said|used to|no longer)\b|忘掉|忘记|删掉|删除|不要记|不再|假如|如果|是否|吗|引用|曾经/iu
const REAFFIRM =
  /^(?:(?:please\s+)?(?:remember|reaffirm|restore)(?:\s+(?:again|that))?\b|from now on\b|(?:我|请)?(?:重新|再次)?(?:记住|记录|重申(?:一下)?)|以后还是保持)[:：,，\s]*/iu
const REDACTED = /\[redacted(?:-[\w-]+)?\]/i
const CREDENTIAL =
  /\b(?:password|passphrase|secret|pin|api[ _-]*key|token)\s*(?:\s(?:is|was)\s+|[:=]\s*)\S+|(?:密码|口令|密钥|令牌)\s*(?:是|为|[:：=])\s*\S+/iu

function historyFact({ line }: { line: string }) {
  const [fact] = parseBotMemoryFacts(redactSecretLike(line))
  if (!fact?.text) {
    return []
  }
  const secret = REDACTED.test(fact.text) || CREDENTIAL.test(fact.text)
  const context = fact.text.replace(/\[redacted(?:-[\w-]+)?\]/gi, '')
  return [{ ...signature(context), secret }]
}

function forgottenFacts(history: readonly BotMemoryHistoryRow[], now: number) {
  const undone = new Set(history.flatMap(({ by }) => (by.kind === 'undo' ? [by.of] : [])))
  const active = history
    .filter(({ id, at }) => !undone.has(id) && at >= now - READD_GUARD_MS)
    .sort((first, second) => second.at - first.at)
  const restored: ReturnType<typeof signature>[] = []
  return active.flatMap(({ by, change, at }) => {
    restored.push(...change.added.flatMap(historyFact))
    if (by.kind !== 'owner' && by.kind !== 'bot' && by.kind !== 'undo') {
      return []
    }
    return change.removed
      .flatMap(historyFact)
      .filter((fact) => fact.secret || !restored.some((added) => sameFact(fact, added)))
      .map((fact) => ({ ...fact, at }))
  })
}

export function tidyUpForgotten(history: readonly BotMemoryHistoryRow[], now: number) {
  const forgotten = forgottenFacts(history, now)
  const restated = new Set<(typeof forgotten)[number]>()
  const references = new Map<string, string>()

  function matches(text: string) {
    const words = signature(text)
    return forgotten.filter(
      (fact) =>
        containsFact(words, fact) ||
        (fact.secret ? coversContext(fact, words) : sameFact(fact, words))
    )
  }

  function hideLine(line: string): string {
    return CREDENTIAL.test(line) || (forgotten.length && matches(line).length) ? '…' : line
  }

  const hide = (text: string) => redactSecretLike(text).split('\n').map(hideLine).join('\n')

  function ownerLine(line: string, at: number): string {
    const hidden = hideLine(line)
    if (hidden === line || CREDENTIAL.test(line) || REDACTED.test(line)) {
      return hidden
    }
    const clauses = line.split(/(?<=[;；。])/u)
    if (clauses.length > 1 && clauses.some((clause) => hideLine(clause) !== clause)) {
      return clauses.map((clause) => ownerLine(clause, at)).join(' ')
    }
    if (NOT_A_STATEMENT.test(line)) {
      return hidden
    }
    const statement = (parseBotMemoryFacts(line)[0]?.text ?? line).replace(REAFFIRM, '')
    const words = signature(statement)
    const hits = matches(line)
    if (
      !hits.length ||
      hits.some(
        (fact) =>
          fact.secret ||
          at <= fact.at ||
          !sameFact(fact, words) ||
          (!coversContext(fact, words) && fact.plain !== words.plain)
      )
    ) {
      return hidden
    }
    for (const fact of hits) {
      restated.add(fact)
    }
    const reference = `[restated fact ${references.size + 1}]`
    references.set(reference, statement)
    return reference
  }

  function screenChats(chats: readonly TidyUpChat[], pilot: boolean): TidyUpChat[] {
    return budgetChats(chats, pilot, hide).map(({ title, lines }) => ({
      title: title && hide(title),
      lines: lines.map((line) => {
        const question = line.question && hide(line.question)
        const at = line.at
        const clean = redactSecretLike(line.text)
        if (
          line.by !== 'owner' ||
          at === undefined ||
          !forgotten.length ||
          pilot ||
          clean !== line.text
        ) {
          return { ...line, text: hide(clean), question }
        }
        const typed = new Set(ownerTypedSegments(clean))
        const text = clean
          .split(/\r?\n/)
          .map((part) => {
            const normalized = part.replace(/\s+/g, ' ').trim()
            return typed.has(normalized) ? ownerLine(normalized, at) : hideLine(part)
          })
          .join('\n')
        return { ...line, text, question }
      })
    }))
  }

  function blocked(line: string): boolean {
    if (
      redactSecretLike(line) !== line ||
      REDACTED.test(line) ||
      CREDENTIAL.test(line) ||
      line.includes('[restated fact ')
    ) {
      return true
    }
    const [fact] = parseBotMemoryFacts(line)
    return !!fact && matches(fact.text).some((old) => old.secret || !restated.has(old))
  }

  function restore(index: string): string {
    return index.replace(
      /^([-*] (?:\d{4}-\d{2}-\d{2} )?)(\[restated fact \d+\])[ \t]*$/gm,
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
