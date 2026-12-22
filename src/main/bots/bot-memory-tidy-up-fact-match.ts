import { keyWords, lineWords } from './soul-memory/bot-memory-line-words'

export function signature(text: string) {
  const normalized = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}/g, ' ')
    .replace(/(\d),(?=\d{3}(?:\D|$))/g, '$1')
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
  const han = new Set(plain.match(/\p{Script=Han}/gu))
  const numbers = [...new Set(normalized.match(/\d+(?:\.\d+)?/g))].sort().join(' ')
  const negative = /\b(?:no|not|never|don't|avoid|without)\b|不|勿|禁止|别|无需|非|未|莫/u.test(
    normalized.replace(/不错|不断|不论|不要紧|非常|未来/gu, '')
  )
  return { plain, words, han, numbers, negative }
}

type Signature = ReturnType<typeof signature>

export function containsFact(words: Signature, fact: Signature) {
  if (!fact.plain || !words.plain.includes(fact.plain)) {
    return false
  }
  return fact.han.size > 0 || ` ${words.plain} `.includes(` ${fact.plain} `)
}

function overlap(first: Set<string>, second: Set<string>) {
  let common = 0
  for (const word of first) {
    if (second.has(word)) {
      common++
    }
  }
  return common
}

export function coversContext(fact: Signature, words: Signature) {
  return fact.words.size > 0 && overlap(fact.words, words.words) === fact.words.size
}

export function sameFact(first: Signature, second: Signature): boolean {
  if (first.plain && first.plain === second.plain) {
    return true
  }
  if (first.numbers !== second.numbers || first.negative !== second.negative) {
    return false
  }
  const size = Math.min(first.words.size, second.words.size)
  if (size < 2) {
    return false
  }
  const common = overlap(first.words, second.words)
  const similarity = common / (first.words.size + second.words.size - common)
  if (similarity >= (size >= 5 ? 0.66 : 0.8) || (size >= 3 && similarity >= size / (size + 1))) {
    return true
  }
  const hanCount = Math.min(first.han.size, second.han.size)
  if (size >= 4 && (common === size || ((size >= 5 || hanCount >= 4) && common / size >= 0.75))) {
    return true
  }
  return (
    hanCount >= 10 &&
    common >= 6 &&
    common / size >= 0.5 &&
    overlap(first.han, second.han) / hanCount >= 0.7
  )
}
