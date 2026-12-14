import { describe, expect, it } from 'vitest'
import { connectorReasoningTail } from './connector-turn-activity-line'
import { CONNECTOR_TURN_PROGRESS_LIMITS } from './connector-turn-progress-contract'

describe('connectorReasoningTail', () => {
  it('folds whitespace to one line and keeps short reasoning whole', () => {
    expect(connectorReasoningTail('  first\n\tsecond   line  ')).toBe('first second line')
  })

  it('fails closed when the text looks like it holds a secret', () => {
    expect(connectorReasoningTail('calling with api_key = sk-abcdefgh12345678')).toBe('')
    expect(connectorReasoningTail('normal line\nAuthorization: Bearer abcdef123456')).toBe('')
    const block = [
      '-----BEGIN EXAMPLE KEY-----',
      ...Array.from({ length: 60 }, (_, index) => `benign block line ${index} ${'x'.repeat(20)}`),
      '-----END EXAMPLE KEY-----'
    ].join('\n')
    expect(connectorReasoningTail(block)).toBe('')
  })

  it('fails closed before folding input past the scan bound', () => {
    const max = CONNECTOR_TURN_PROGRESS_LIMITS.maxReasoningScanChars
    expect(connectorReasoningTail('a'.repeat(max + 1))).toBe('')
  })

  it('keeps at most 200 code points from the tail without splitting surrogate pairs', () => {
    const max = CONNECTOR_TURN_PROGRESS_LIMITS.maxReasoningTailChars
    const text = `${'a'.repeat(30)}${'😀'.repeat(max)}`
    const tail = connectorReasoningTail(text)
    expect(Array.from(tail)).toHaveLength(max)
    expect(tail.startsWith('\u2026')).toBe(true)
    expect(tail.isWellFormed()).toBe(true)
    expect(tail).toBe(`\u2026${'😀'.repeat(max - 1)}`)
  })

  it('returns an empty line for empty input', () => {
    expect(connectorReasoningTail(' \n\t ')).toBe('')
  })
})
