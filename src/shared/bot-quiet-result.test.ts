import { describe, expect, it } from 'vitest'
import {
  classifyQuietBotResult,
  isQuietBotMessageBlocks,
  isQuietBotResult,
  quietBotAnswer,
  quietBotAnswerBlocks,
  quietBotResultText,
  stripQuietBotMarker
} from './bot-quiet-result'
import { isDirectUserJournalMessage, isDirectUserNativeChatMessage } from './bot-quiet-dirty-tail'
import { nativeChatMessageSenderFields } from './native-chat-message-sender-fields'
import { NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE } from './native-chat/transcript/continuation/native-chat-usage-limit-cut'
import type { NativeChatMessage } from './native-chat/native-chat-types'
import { nativeChatQuietAnswers } from './native-chat/transcript/turns/native-chat-acting-turns'
import {
  nativeChatTurnFold,
  nativeChatTurnFoldRow
} from './native-chat/transcript/folding/native-chat-turn-fold'
import {
  nativeChatQuietTurns,
  nativeChatUndrawnQuietAnswers
} from './native-chat/transcript/turns/native-chat-quiet-turns'
import { AGENT_SESSION_REPLY_BOUNDARY_FRAME } from './agent-session/journal/agent-session-reply-boundary'
import { assistantReplyProse } from './agent-session/view/messages/agent-session-conversation-outline'

it('reads a message as only the marker however the model dressed it', () => {
  for (const text of ['NO_REPLY', '\n\nNO_REPLY\n', '**NO_REPLY.**', '`NO_REPLY`!']) {
    expect(isQuietBotResult(text)).toBe(true)
  }
  for (const text of [
    '',
    '  ',
    'Done.\n\nNO_REPLY',
    'NO_REPLY NO_REPLY',
    'XNO_REPLY',
    'NO_REPLY is a marker',
    'NO_REPLYgm, nothing new here',
    'NO_REPLY\ngm',
    'NO_REPLYseventeenCharsXXX',
    'NO_REPLY_TOKEN'
  ]) {
    expect(isQuietBotResult(text)).toBe(false)
  }
})

it('reads a marker with junk glued to its end as only the marker', () => {
  // Some models end a silent turn with stray characters fused onto the marker.
  for (const text of [
    'NO_REPLYgm',
    'NO_REPLYgm\n',
    'NO_REPLY志',
    'NO_REPLYitems',
    'NO_REPLYdone.',
    'NO_REPLYPUBLICATION',
    '**NO_REPLYgm**',
    '__NO_REPLY__',
    'NO_REPLYX'
  ]) {
    expect(isQuietBotResult(text)).toBe(true)
  }
  expect(
    quietBotAnswer('NO_REPLYgm\n', {
      botAnswer: true,
      streaming: false,
      inAutomationTurn: false,
      inActingTurn: false
    })
  ).toEqual({ quiet: true, words: '', nothingToReport: true })
})

it('reads a marker stacked over its glued variant as only the marker', () => {
  // High-throughput bots fuse a stray token onto one line and repeat the bare marker on the next.
  for (const text of [
    'NO_REPLYrefresh_thought\nNO_REPLY',
    'NO_REPLYqc\n\nNO_REPLY\n',
    '**NO_REPLY**\nNO_REPLY志\n',
    'NO_REPLY\nNO_REPLY'
  ]) {
    expect(isQuietBotResult(text)).toBe(true)
  }
  expect(
    quietBotAnswer('NO_REPLYrefresh_thought\nNO_REPLY', {
      botAnswer: true,
      streaming: false,
      inAutomationTurn: false,
      inActingTurn: false
    })
  ).toEqual({ quiet: true, words: '', nothingToReport: true })
  expect(
    quietBotAnswer('NO_REPLYrefresh_thought\nNO_REPLY', {
      botAnswer: true,
      streaming: true,
      inAutomationTurn: false,
      inActingTurn: false
    })
  ).toEqual({ quiet: false, words: '', nothingToReport: false })
})

it('reads a message as quiet exactly when every non-blank line is a strict or valid glued marker', () => {
  const strictLine = /^[`*_]*NO_REPLY[`*_.!]*$/
  const gluedLine = /^[`*_]*NO_REPLY[\p{L}\p{N}][\p{L}\p{N}\p{M}_-]{0,15}[`*_.!]*$/u
  const lineByLine = (message: string) => {
    const trimmed = message.trim()
    if (!trimmed) {
      return false
    }
    const lines = trimmed
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    if (lines.length === 0) {
      return false
    }
    if (lines.every((line) => strictLine.test(line))) {
      return true
    }
    return (
      trimmed.length <= 240 &&
      lines.length <= 4 &&
      lines.every((line) => strictLine.test(line) || gluedLine.test(line))
    )
  }
  const pieces = ['NO_REPLY', '**', '_', 'gm', '志', ' ', '\t', '\r', '\n', '\n\n', 'x y', '.']
  let seed = 68678
  const nextPiece = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
    return pieces[(seed >>> 16) % pieces.length]!
  }
  for (let sample = 0; sample < 5000; sample++) {
    let message = ''
    for (let piece = sample % 9; piece > 0; piece--) {
      message += nextPiece()
    }
    expect(isQuietBotResult(message), JSON.stringify(message)).toBe(lineByLine(message))
  }
  expect(isQuietBotResult(`${'NO_REPLY**\n'.repeat(40)}Done.`)).toBe(false)
})

it.each([
  ['Checked it.\n\nNO_REPLY', 'Checked it.'],
  ['Checked it.\n\nNO_REPLYgm', 'Checked it.'],
  ['Done. NO_REPLYitems', 'Done.'],
  ['NO_REPLYgm\nChecked it.', 'Checked it.'],
  ['NO_REPLYgm Checked it.', 'Checked it.'],
  ['NO_REPLY_TOKEN is set.', 'NO_REPLY_TOKEN is set.'],
  ['NO_REPLYseventeenCharsXXX Checked it.', 'NO_REPLYseventeenCharsXXX Checked it.'],
  ['See **Done. NO_REPLY**', 'See **Done. NO_REPLY**'],
  ['See _Done. NO_REPLY_', 'See _Done. NO_REPLY_'],
  ['See **first\n2. Done. NO_REPLY**', 'See **first\n2. Done. NO_REPLY**'],
  [
    '10. Example\n\n    Check `first\n    NO_REPLY`.NO_REPLY\nNO_REPLY',
    '10. Example\n\n    Check `first\n    NO_REPLY`.'
  ],
  ['Checked *file*. NO_REPLY*', 'Checked *file*.'],
  ['Done. **NO_REPLYgm_**', 'Done.'],
  ['Done. **_NO_REPLY_.**', 'Done.'],
  ['Done. **NO_REPLY**', 'Done.'],
  ['NO_REPLY Checked it.', 'Checked it.'],
  ['NO_REPLY\r\nChecked it.\r\n**NO_REPLY**', 'Checked it.'],
  ['NO_REPLY\r\n\r\n**NO_REPLY**\r\n  Done.\r\n\r\nNO_REPLY\r\n**NO_REPLY**', '  Done.'],
  ['NO_REPLY\n  **NO_REPLY**\r\n\tNO_REPLY\n  Done.', '  Done.'],
  ['`NO_REPLY` is broken', '`NO_REPLY` is broken'],
  ['Use NO_REPLY when nothing needs a reply.', 'Use NO_REPLY when nothing needs a reply.'],
  ['Use NO_REPLY', 'Use NO_REPLY'],
  ['````\nNO_REPLY\n````', '````\nNO_REPLY\n````'],
  ['The NO_REPLYgm reply leaked.', 'The NO_REPLYgm reply leaked.'],
  ['NO_REPLY NO_REPLY', 'NO_REPLY NO_REPLY'],
  [
    "Wait — that's just my thought. Outputting strictly NO_REPLY now.NO_REPLY",
    "Wait — that's just my thought. Outputting strictly NO_REPLY now."
  ],
  ["Let's just output NO_REPLY.NO_REPLY", "Let's just output NO_REPLY."],
  ['Outputting **NO_REPLY**.NO_REPLY', 'Outputting **NO_REPLY**.'],
  ['Outputting "NO_REPLY".NO_REPLY', 'Outputting "NO_REPLY".'],
  ['Got it. Noted.NO_REPLY', 'Got it. Noted.'],
  ['Is a reply needed? No.NO_REPLY', 'Is a reply needed? No.'],
  ['Done!NO_REPLY', 'Done!'],
  ['完成。NO_REPLY', '完成。'],
  ['请注意。NO_REPLY是静默标记', '请注意。NO_REPLY是静默标记'],
  ['説明！ NO_REPLYは制御用', '説明！ NO_REPLYは制御用'],
  ['確認！ **NO_REPLY**', '確認！'],
  ['確認？NO_REPLY', '確認？'],
  ['查看 `完成。NO_REPLY`。NO_REPLY', '查看 `完成。NO_REPLY`。'],
  ['Ready?NO_REPLY', 'Ready?'],
  ['Wait...NO_REPLY', 'Wait...'],
  ['Done.**NO_REPLY**', 'Done.'],
  ['Done.`NO_REPLY`', 'Done.'],
  ['Done.NO_REPLYgm', 'Done.'],
  ['Done.NO_REPLY\nNO_REPLY', 'Done.'],
  ['Updated `src/foo.ts`.NO_REPLY', 'Updated `src/foo.ts`.'],
  ['Updated `src/foo.ts``.NO_REPLY', 'Updated `src/foo.ts``.NO_REPLY'],
  ['See *foo**.NO_REPLY', 'See *foo**.NO_REPLY'],
  ['Use ` as the delimiter. Done.NO_REPLY', 'Use ` as the delimiter. Done.'],
  ['Check `a` and done.NO_REPLY', 'Check `a` and done.'],
  ['Done.NO_REPLY_TOKEN', 'Done.NO_REPLY_TOKEN'],
  ['Check `foo.NO_REPLY`', 'Check `foo.NO_REPLY`'],
  ['Check `foo.NO_REPLY`.', 'Check `foo.NO_REPLY`.'],
  ['Use `` as delimiter, then `a b.`NO_REPLY`', 'Use `` as delimiter, then `a b.`NO_REPLY`'],
  ['See "foo.NO_REPLY"', 'See "foo.NO_REPLY"'],
  ['See (foo.NO_REPLY)', 'See (foo.NO_REPLY)'],
  ['See **foo.NO_REPLY**', 'See **foo.NO_REPLY**'],
  ['See _foo.NO_REPLY_', 'See _foo.NO_REPLY_'],
  ['See a.b.NO_REPLY', 'See a.b.NO_REPLY'],
  ['See foo_bar.NO_REPLY', 'See foo_bar.NO_REPLY'],
  ['See src/foo.NO_REPLY', 'See src/foo.NO_REPLY'],
  ['See https://example.com/a.NO_REPLY', 'See https://example.com/a.NO_REPLY'],
  ['See getBot().NO_REPLY', 'See getBot().NO_REPLY'],
  ['Use obj?.NO_REPLY', 'Use obj?.NO_REPLY'],
  ['Use obj!.NO_REPLY', 'Use obj!.NO_REPLY'],
  ['Check .NO_REPLY', 'Check .NO_REPLY'],
  ['See foo.NO_REPLY.ts', 'See foo.NO_REPLY.ts'],
  ['    Done.NO_REPLY', '    Done.NO_REPLY'],
  ['Answer\n\n    Done.NO_REPLY', 'Answer\n\n    Done.NO_REPLY'],
  ['Answer\n    Done.NO_REPLY', 'Answer\n    Done.'],
  ['\tDone.NO_REPLY', '\tDone.NO_REPLY'],
  ['```ts\nDone.NO_REPLY', '```ts\nDone.NO_REPLY'],
  ['```ts\nconst x = 1\n```\nDone.NO_REPLY', '```ts\nconst x = 1\n```\nDone.'],
  ['Done.**NO_REPLY', 'Done.**NO_REPLY'],
  ['Check `Done. NO_REPLY`', 'Check `Done. NO_REPLY`'],
  ['Answer\n\n    Done. NO_REPLY', 'Answer\n\n    Done. NO_REPLY'],
  ['Answer\n    Done. NO_REPLY', 'Answer\n    Done.'],
  ['Answer\n\n    NO_REPLY', 'Answer\n\n    NO_REPLY'],
  ['Answer\n\n    NO_REPLY\n\nNO_REPLY', 'Answer\n\n    NO_REPLY'],
  ['- Example\n  ~~~\n  NO_REPLY\n\nNO_REPLY', '- Example\n  ~~~\n  NO_REPLY'],
  ['-     # Title\n    NO_REPLY', '-     # Title'],
  ['- Item\n===\n    NO_REPLY', '- Item\n==='],
  ['> Item\n===\n    NO_REPLY', '> Item\n==='],
  ['- Item\n<!-- end -->\n\n    NO_REPLY\n\nNO_REPLY', '- Item\n<!-- end -->\n\n    NO_REPLY'],
  ['Answer\n2. # Title\n       NO_REPLY', 'Answer\n2. # Title'],
  ['> # Intro\n    NO_REPLY', '> # Intro\n    NO_REPLY'],
  ['> Item\n> ===\n    NO_REPLY', '> Item\n> ===\n    NO_REPLY'],
  ['>\n> ===\n    NO_REPLY', '>\n> ==='],
  ['> - Item\n> ===\n    NO_REPLY', '> - Item\n> ==='],
  ['<pre>\nfoo\n\n    NO_REPLY', '<pre>\nfoo'],
  ['<?x\n# H\n    NO_REPLY', '<?x\n# H'],
  ['<?x?>\n    NO_REPLY', '<?x?>\n    NO_REPLY'],
  ['```\nx\n```~\nDone.NO_REPLY', '```\nx\n```~\nDone.NO_REPLY'],
  ['~~~\nx\n~~~\t\nDone.NO_REPLY', '~~~\nx\n~~~\t\nDone.'],
  ['<!-- a\n\n    NO_REPLY', '<!-- a'],
  ['<div>\n> # Intro\n    NO_REPLY', '<div>\n> # Intro'],
  [
    '> quoted\n<div\tclass="test">\n# Heading\n    NO_REPLY',
    '> quoted\n<div\tclass="test">\n# Heading'
  ],
  ['>  <span>\n    NO_REPLY', '>  <span>\n    NO_REPLY'],
  ['1. Item\n  2. ~~~\n    NO_REPLY', '1. Item\n  2. ~~~\n    NO_REPLY'],
  ['> <div>\n# H\n> # H\n    NO_REPLY', '> <div>\n# H\n> # H\n    NO_REPLY'],
  ['<pre>\n</style>\n> # H\n    NO_REPLY', '<pre>\n</style>\n> # H\n    NO_REPLY'],
  ['<span title=">">\n# H\n    NO_REPLY', '<span title=">">\n# H'],
  ['# Title\n    NO_REPLY', '# Title\n    NO_REPLY'],
  ['Title\n===\n    NO_REPLY\n\nNO_REPLY', 'Title\n===\n    NO_REPLY'],
  ['~~~\nx\n~~~\n    NO_REPLY', '~~~\nx\n~~~\n    NO_REPLY'],
  ['Answer\n    NO_REPLY', 'Answer'],
  ['- Answer\n\n    NO_REPLY', '- Answer'],
  ['- Answer\n\n      NO_REPLY', '- Answer\n\n      NO_REPLY'],
  ['```ts\nDone. NO_REPLY', '```ts\nDone. NO_REPLY'],
  ['```ts\nNO_REPLY', '```ts\nNO_REPLY'],
  ['```ts\nNO_REPLY\n```\nNO_REPLY', '```ts\nNO_REPLY\n```'],
  ['- ```bash\n  npm test\n  ```\n\nNO_REPLY', '- ```bash\n  npm test\n  ```'],
  ['- x\n  ```\n  code\n\nNO_REPLY', '- x\n  ```\n  code'],
  ['Fixed.\n```NO_REPLY', 'Fixed.']
])('keeps the words of a non-quiet bot answer (%j)', (input, expected) => {
  expect(
    quietBotAnswer(input, {
      botAnswer: true,
      streaming: false,
      inAutomationTurn: false,
      inActingTurn: false
    })
  ).toEqual({ words: expected, quiet: false, nothingToReport: false })
})

it('holds back only the reply still being written, while it may be exactly the marker', () => {
  const leftOut = (
    texts: string[],
    working = true,
    thought = false,
    botAnswers = false
  ): number[] => {
    const rows = texts.map((text, at): NativeChatMessage => {
      const blocks = ['', text].map((each) => ({ type: 'text' as const, text: each }))
      return { id: `${at}`, role: 'assistant', blocks, timestamp: at, source: 'hook' }
    })
    if (thought) {
      rows.push({ ...rows.at(-1)!, id: 'thought', role: 'reasoning' })
    }
    const none = new Set<string>()
    const keys = rows.map(() => 't')
    const turns = { ...nativeChatQuietAnswers(rows, keys, { botAnswers }), automationTurns: none }
    return [...nativeChatUndrawnQuietAnswers(rows, keys, { ...turns, working: () => working })]
  }
  // A finished reply shows as soon as a newer one starts.
  expect(leftOut(['NO', 'N'])).toEqual([1])
  // The marker never shows on its way in; a settled turn hides it on its own.
  expect([leftOut(['NO_']), leftOut(['NO_REPLY\n'])]).toEqual([[0], [0]])
  // A bot's may be dressed or stacked.
  expect(leftOut(['**NO_'], true, false, true)).toEqual([0])
  expect(leftOut(['NO_REPLY\n  NO_'], true, false, true)).toEqual([0])
  // A thought after it ends the reply: the whole marker stays out, a real reply shows.
  expect([leftOut(['NO_REPLY'], true, true), leftOut(['NO'], true, true)]).toEqual([[0], []])
  // A real reply shows once its words or its turn's end rule the marker out.
  expect([leftOut(['NO, one is open.']), leftOut(['NO'], false)]).toEqual([[], []])
  expect(leftOut(['```\nNO_REPLY'])).toEqual([])
})

describe('outside a bot chat', () => {
  const undrawn = (texts: string[], turnKey: string | undefined, botAnswers = false): number[] => {
    const rows = texts.map((text, at): NativeChatMessage => ({
      id: `${at}`,
      role: 'assistant',
      blocks: [{ type: 'text', text }],
      timestamp: at,
      source: 'transcript'
    }))
    const keys = rows.map(() => turnKey)
    const turns = {
      ...nativeChatQuietAnswers(rows, keys, { botAnswers }),
      automationTurns: new Set<string>()
    }
    return [...nativeChatUndrawnQuietAnswers(rows, keys, { ...turns, working: () => false })]
  }

  it('never loses a real answer that starts with the marker', () => {
    const row = { botAnswer: false, streaming: false, inAutomationTurn: false, inActingTurn: true }
    expect(quietBotAnswer('NO_REPLY.md', row).words).toBe('NO_REPLY.md')
    expect(undrawn(['NO_REPLY.md', 'NO_REPLY=false'], 't')).toEqual([])
  })

  it('keeps a real answer that starts with the marker in a turn nobody typed', () => {
    const mail: NativeChatMessage = {
      id: 'mail',
      role: 'user',
      blocks: [{ type: 'text', text: 'Which file?' }],
      timestamp: 0,
      source: 'transcript',
      orcaNotice: 'card-answer'
    }
    const answer: NativeChatMessage = {
      ...mail,
      id: 'answer',
      role: 'assistant',
      orcaNotice: undefined,
      blocks: [{ type: 'text', text: 'NO_REPLY.md' }]
    }
    const status = { startedAt: 0, thinking: false, workedSeconds: 1 }
    const quiet = nativeChatQuietTurns(
      [mail, answer],
      ['mail', 'mail'],
      { mail: status },
      () => false
    )
    expect(quiet.turns.size).toBe(0)
  })

  it('keeps the answer each reply of a closed turn gave before a hidden marker', () => {
    const say = (
      id: string,
      blocks: NativeChatMessage['blocks'],
      role: NativeChatMessage['role'] = 'assistant'
    ): NativeChatMessage => ({ id, role, blocks, timestamp: 0, source: 'transcript' })
    const boundary = {
      type: 'text',
      text: '',
      providerFrame: {
        ...AGENT_SESSION_REPLY_BOUNDARY_FRAME,
        payload: { head: '', byteLength: 0, digest: '', truncated: false }
      }
    } as const
    const rows = [
      say('file', [
        { type: 'text', text: 'NO_REPLY.md' },
        { type: 'tool-call', name: 'TaskStop', input: {}, state: 'completed' }
      ]),
      say('marker-1', [{ type: 'text', text: 'NO_REPLY' }]),
      say('wakeup', [boundary], 'system'),
      say('picture', [{ type: 'image-ref', path: '/chart.png' }]),
      say('marker-2', [{ type: 'text', text: 'NO_REPLY' }])
    ]
    const keys = rows.map(() => 't')
    const quiet = nativeChatQuietAnswers(rows, keys, {})
    const turns = { ...quiet, automationTurns: new Set<string>(), working: () => false }
    const undrawn = nativeChatUndrawnQuietAnswers(rows, keys, turns)
    const { foldedRows } = nativeChatTurnFold({
      rows: rows.map((row) => nativeChatTurnFoldRow(row, 't', undefined)),
      markerAnswers: quiet.markerAnswers,
      settledTurnKeys: new Set(['t']),
      expandedTurnKeys: new Set()
    })
    expect(
      rows.flatMap(({ id }, at) => (undrawn.has(at) || foldedRows.has(at) ? [] : [id]))
    ).toEqual(['file', 'wakeup', 'picture'])
  })

  it('never drops an answer whose turn is unknown for a later one', () => {
    expect(undrawn(['NO_REPLY', 'NO_REPLY'], undefined)).toEqual([])
    // A bot's chat says it once.
    expect(undrawn(['NO_REPLY', 'NO_REPLY'], undefined, true)).toEqual([0])
  })
})

it('keeps NO_REPLY inside unclosed code blocks and inline code while streaming', () => {
  const streamingRow = {
    botAnswer: true,
    streaming: true,
    inAutomationTurn: false,
    inActingTurn: false
  }
  expect(quietBotAnswer('完成。NO_RE', streamingRow).words).toBe('完成。')
  const explanation = '请注意。NO_REPLY是静默标记'
  expect(quietBotAnswer(explanation, streamingRow).words).toBe(explanation)
  expect(quietBotAnswer('```ts\nNO_REPLY', streamingRow)).toEqual({
    words: '```ts\nNO_REPLY',
    quiet: false,
    nothingToReport: false
  })
  expect(quietBotAnswer('Answer\n\n    NO_REPLY\n\nNO_RE', streamingRow).words).toBe(
    'Answer\n\n    NO_REPLY'
  )
  expect(quietBotAnswer('Check `Done. NO_REPLY', streamingRow)).toEqual({
    words: 'Check `Done. NO_REPLY',
    quiet: false,
    nothingToReport: false
  })
})

it('never leaves a real answer that starts with the marker out of a preview', () => {
  expect(assistantReplyProse([{ type: 'text', text: 'NO_REPLY=false' }])).toBe('NO_REPLY=false')
})

it('holds a possible inline marker while a reply is streaming', () => {
  const row = {
    botAnswer: true,
    streaming: true,
    inAutomationTurn: false,
    inActingTurn: false
  }
  for (const tail of ['NO_', 'NO_REPLY', '**NO_RE', '**NO_REPLY**']) {
    expect(quietBotAnswer(`Done. ${tail}`, row).words).toBe('Done.')
    expect(quietBotAnswer(`Done.${tail}`, row).words).toBe('Done.')
  }
  expect(quietBotAnswer('Done. NO_REPLYgm', row).words).toBe('Done.')
  expect(quietBotAnswer('Done.NO_REPLYgm', row).words).toBe('Done.')
  expect(quietBotAnswer('NO_REPLYg', row).words).toBe('')
  expect(quietBotAnswer('Done. NO_REPLY is', row).words).toBe('Done. NO_REPLY is')
  expect(quietBotAnswer('Use NO_REPLY', row).words).toBe('Use NO_REPLY')
  for (const kept of ['Check `foo.NO_', 'See "foo.NO_', 'See (foo.NO_', 'Done.NO_REPLY_']) {
    expect(quietBotAnswer(kept, row).words).toBe(kept)
  }
})

it('shows partial-looking tokens after their streamed line ends', () => {
  const row = {
    botAnswer: true,
    streaming: true,
    inAutomationTurn: false,
    inActingTurn: false
  }
  for (const text of ['Done.\nNO_RE\n', 'Done. NO_RE\r\n', 'Done.NO_RE\n', 'Done.\nNO_RE\n  ']) {
    expect(quietBotAnswer(text, row).words).toBe(text)
  }
  expect(quietBotAnswer('Done.\nNO_RE', row).words).toBe('Done.')
  expect(quietBotAnswer('Done.\nNO_REPLY\n', row).words).toBe('Done.')
  expect(quietBotAnswer('Done.NO_REPLY\n', row).words).toBe('Done.')
})

it('keeps text and attachment blocks between standalone markers', () => {
  const marker = { type: 'text', text: 'NO_REPLY' } as const
  const attachment = { type: 'image-ref', path: '/tmp/report.png' } as const
  const answer = { type: 'text', text: 'Checked it.' } as const
  expect(
    quietBotAnswerBlocks([marker, attachment, marker, answer, marker, marker], {
      botAnswer: true,
      streaming: false,
      inAutomationTurn: false,
      inActingTurn: false
    })
  ).toEqual({ blocks: [attachment, answer], nothingToReport: false })
})

it('renders repeated marker-only blocks like one marker block', () => {
  const marker = { type: 'text', text: 'NO_REPLY' } as const
  const attachment = { type: 'image-ref', path: '/tmp/report.png' } as const
  const row = {
    botAnswer: true,
    streaming: false,
    inAutomationTurn: false,
    inActingTurn: false
  }
  expect(quietBotAnswerBlocks([marker, attachment, marker], row)).toEqual({
    blocks: [attachment],
    nothingToReport: true
  })
  expect(quietBotAnswerBlocks([marker, marker], { ...row, inActingTurn: true })).toEqual({
    blocks: [],
    nothingToReport: false
  })
  expect(quietBotAnswerBlocks([marker, marker], { ...row, streaming: true })).toEqual({
    blocks: [],
    nothingToReport: false
  })
})

it('classifies all observed dirty-tail generations and variants narrowly', () => {
  const positives: readonly (readonly [
    string,
    'strict' | 'glued_slip' | 'self_corrected_bookend'
  ])[] = [
    ['NO_REPLY', 'strict'],
    ['NO_REPLY\nNO_REPLY', 'strict'],
    ['NO_REPLY力量\n', 'glued_slip'],
    ['NO_REPLY力量\n\n', 'glued_slip'],
    ['NO_REPLYを進めた', 'glued_slip'],
    ['NO_REPLYrestore', 'glued_slip'],
    [
      "NO_REPLYを進めた\nWait — caught myself before emitting! Let's output EXACTLY `NO_REPLY` with zero extra characters.NO_REPLY",
      'self_corrected_bookend'
    ],
    [
      'NO_REPLYを進めた\nSTOP! Output literally ONLY `NO_REPLY`.NO_REPLY\n',
      'self_corrected_bookend'
    ],
    ['NO_REPLYrestore\nOutput strictly `NO_REPLY` only!NO_REPLY\n', 'self_corrected_bookend'],
    [
      'NO_REPLY力量\nOops, emit only `NO_REPLY` with nothing else.\nNO_REPLY',
      'self_corrected_bookend'
    ],
    ['NO_REPLY\nSTOP! Output ONLY `NO_REPLY` now.NO_REPLY', 'self_corrected_bookend'],
    [
      "NO_REPLYgm\nWait — that's just my thought. Outputting strictly NO_REPLY now.NO_REPLY",
      'self_corrected_bookend'
    ]
  ]
  for (const [sample, expectedKind] of positives) {
    expect(classifyQuietBotResult(sample), JSON.stringify(sample)).toBe(expectedKind)
    expect(isQuietBotResult(sample), JSON.stringify(sample)).toBe(true)
    expect(quietBotResultText(sample), JSON.stringify(sample)).toBe('')
  }
})

it('rejects substantive replies, discussion of NO_REPLY, punctuation tails, and oversized inputs', () => {
  const negatives = [
    'NO_REPLY 是什么意思？',
    'NO_REPLY: 已完成任务',
    'NO_REPLY:已完成任务',
    'NO_REPLY：已处理',
    '为什么会出现 NO_REPLY力量 这种回复？',
    '我检查了 NO_REPLY 逻辑，发现需要修复 2 处',
    'NO_REPLY力量，另外我已经帮你把任务 157 关掉了',
    'NO_REPLY力量，已处理',
    'NO_REPLY力量。',
    'NO_REPLY力量？',
    'NO_REPLY(备注)',
    'NO_REPLY（备注）',
    'NO_REPLY\n我已经修好了构建脚本，测试全绿。',
    'NO_REPLY 是静默协议，刚才我们确认它不该发给用户，详见文档关于 NO_REPLY',
    'NO_REPLY 是静默标记，本次我查了 3 个文件，修复完成，不是 NO_REPLY',
    'NO_REPLY\nWait — I found a bug in src/foo.ts! Output only NO_REPLY.NO_REPLY',
    'NO_REPLY\nDo not output only NO_REPLY.NO_REPLY',
    'NO_REPLY\nOutput of the build check passed cleanly; final marker is NO_REPLY',
    `NO_REPLY\n${'Output only NO_REPLY. '.repeat(12)}NO_REPLY`,
    'NO_REPLYgm\nNO_REPLYgm\nNO_REPLYgm\nNO_REPLYgm\nNO_REPLYgm',
    'NO_REPLY_TOKEN',
    'NO_REPLYseventeenCharsXXX'
  ]
  for (const sample of negatives) {
    expect(classifyQuietBotResult(sample), JSON.stringify(sample)).toBeNull()
    expect(isQuietBotResult(sample), JSON.stringify(sample)).toBe(false)
  }
  expect(stripQuietBotMarker('NO_REPLY: 已完成任务')).toBe('NO_REPLY: 已完成任务')
  expect(stripQuietBotMarker('NO_REPLY：已处理')).toBe('NO_REPLY：已处理')
  expect(stripQuietBotMarker('NO_REPLY力量，另外我已经帮你把任务 157 关掉了')).toBe(
    'NO_REPLY力量，另外我已经帮你把任务 157 关掉了'
  )
})

it('disables dirty-tail matching on direct user turns while preserving strict NO_REPLY', () => {
  expect(classifyQuietBotResult('NO_REPLY', { allowDirtyTail: false })).toBe('strict')
  expect(classifyQuietBotResult('**NO_REPLY**\nNO_REPLY', { allowDirtyTail: false })).toBe('strict')
  for (const dirty of [
    'NO_REPLY力量\n',
    "NO_REPLYを進めた\nWait — caught myself before emitting! Let's output EXACTLY `NO_REPLY` with zero extra characters.NO_REPLY",
    'NO_REPLYを進めた\nSTOP! Output literally ONLY `NO_REPLY`.NO_REPLY\n',
    'NO_REPLYrestore\nOutput strictly `NO_REPLY` only!NO_REPLY\n'
  ]) {
    expect(classifyQuietBotResult(dirty, { allowDirtyTail: false })).toBeNull()
    expect(isQuietBotResult(dirty, { allowDirtyTail: false })).toBe(false)
    expect(
      quietBotAnswer(dirty, {
        botAnswer: true,
        streaming: false,
        inAutomationTurn: false,
        inActingTurn: false,
        allowDirtyTail: false
      })
    ).toEqual({ quiet: false, words: dirty, nothingToReport: false })
  }
  expect(
    quietBotAnswer('NO_REPLY力量 是词表滑出导致的。', {
      botAnswer: true,
      streaming: false,
      inAutomationTurn: false,
      inActingTurn: false,
      allowDirtyTail: false
    })
  ).toEqual({ quiet: false, words: 'NO_REPLY力量 是词表滑出导致的。', nothingToReport: false })
})

it('holds back streaming 2nd/3rd-gen dirty tails and prefixes without exposing meta prose', () => {
  const streamingRow = {
    botAnswer: true,
    streaming: true,
    inAutomationTurn: false,
    inActingTurn: false
  }
  const heldSamples = [
    "NO_REPLYを進めた\nWait — caught myself before emitting! Let's output EXACTLY `NO_REPLY` with zero extra characters.NO_REPLY",
    'NO_REPLYを進めた\nSTOP! Output literally ONLY `NO_REPLY`.NO_REPLY\n',
    'NO_REPLYrestore\nOutput strictly `NO_REPLY` only!NO_REPLY\n',
    'NO_REPLYを進めた\nWait — cau',
    'NO_REPLYを進めた\nSTOP! Output lit',
    'NO_REPLYrestore\nOutput strictly `NO_REPLY` only!NO_RE'
  ]
  for (const sample of heldSamples) {
    expect(quietBotAnswer(sample, streamingRow).words, JSON.stringify(sample)).toBe('')
  }
  expect(quietBotAnswer('NO_REPLY\nChecked it.', streamingRow).words).toBe('Checked it.')
  expect(quietBotAnswer('NO_REPLY\n我已经修好了', streamingRow).words).toBe('我已经修好了')
  expect(quietBotAnswer('NO_REPLY\nWait — I found a bug', streamingRow).words).toBe(
    'Wait — I found a bug'
  )
})

it('silences multi-block split 2nd/3rd-gen dirty tails across settled and streaming rows', () => {
  const splits = [
    [
      { type: 'text' as const, text: 'NO_REPLYを進めた' },
      { type: 'text' as const, text: 'STOP! Output literally ONLY `NO_REPLY`.NO_REPLY\n' }
    ],
    [
      { type: 'text' as const, text: 'NO_REPLYを進めた\nSTOP! Output literally ONLY `NO_REPLY`.' },
      { type: 'text' as const, text: 'NO_REPLY\n' }
    ],
    [
      { type: 'text' as const, text: 'NO_REPLYを進めた\nWait — caught myself before emitting!' },
      {
        type: 'text' as const,
        text: "Let's output EXACTLY `NO_REPLY` with zero extra characters.NO_REPLY"
      }
    ]
  ]
  const settledRow = {
    botAnswer: true,
    streaming: false,
    inAutomationTurn: false,
    inActingTurn: false
  }
  const streamingRow = { ...settledRow, streaming: true }
  for (const blocks of splits) {
    expect(isQuietBotMessageBlocks(blocks)).toBe(true)
    expect(quietBotAnswerBlocks(blocks, settledRow)).toEqual({
      blocks: [],
      nothingToReport: true
    })
    expect(quietBotAnswerBlocks(blocks, streamingRow)).toEqual({
      blocks: [],
      nothingToReport: false
    })
  }
})

it('catches Antigravity glued backtick bookends, natural 1-word variants, and blocks peel-and-expose', () => {
  const variants = [
    'NO_REPLYを進めた\nSTOP! Output literally ONLY `NO_REPLY`NO_REPLY',
    "NO_REPLYを進めた\nWait — I caught myself before emitting! Let's output EXACTLY `NO_REPLY` with zero extra characters.NO_REPLY",
    'NO_REPLYを進めた\nSTOP! Output literally ONLY `NO_REPLY` without any extra characters.NO_REPLY',
    'NO_REPLYを進めた\nAh, wait! Output strictly `NO_REPLY` only!NO_REPLY',
    'NO_REPLYrestore\nOutputting `NO_REPLY` only, no extra whitespace.NO_REPLY',
    'NO_REPLYを進めた\nDarn, I leaked tokens! Emitting NO_REPLY right away.NO_REPLY'
  ]
  for (const sample of variants) {
    expect(classifyQuietBotResult(sample), JSON.stringify(sample)).toBe('self_corrected_bookend')
    expect(quietBotResultText(sample), JSON.stringify(sample)).toBe('')
  }
  // Even if a glued bookend has negation (so not quiet), stripQuietBotMarker must not peel both ends.
  const negatedBookend = 'NO_REPLYを進めた\nDo not output NO_REPLY.NO_REPLY'
  expect(isQuietBotResult(negatedBookend)).toBe(false)
  expect(stripQuietBotMarker(negatedBookend)).toBe(negatedBookend)

  // P2-2: inline glued prefix does not strip subject discussions on external channels.
  expect(stripQuietBotMarker('NO_REPLY力量 是词表滑出导致的。')).toBe(
    'NO_REPLY力量 是词表滑出导致的。'
  )
  expect(stripQuietBotMarker('NO_REPLYgm is a dirty tail.')).toBe('NO_REPLYgm is a dirty tail.')
})

it('keeps Journal and NativeChatMessage direct-user classification isomorphic across non-direct origins', () => {
  const toProjected = (body: Parameters<typeof nativeChatMessageSenderFields>[0]) => ({
    id: 'm1',
    role: 'user' as const,
    source: 'transcript' as const,
    timestamp: 1,
    blocks: body.kind === 'message' ? body.blocks : [],
    ...nativeChatMessageSenderFields(body, 'user')
  })
  const nonDirectBodies = [
    {
      kind: 'message' as const,
      role: 'user' as const,
      origin: 'connector' as const,
      blocks: [{ type: 'text' as const, text: 'Webhook event' }]
    },
    {
      kind: 'message' as const,
      role: 'user' as const,
      memorySource: 'Item update in room',
      blocks: [{ type: 'text' as const, text: 'Room update' }]
    },
    {
      kind: 'message' as const,
      role: 'user' as const,
      typedBy: { by: 'agent' as const },
      blocks: [{ type: 'text' as const, text: 'CLI send' }]
    },
    {
      kind: 'message' as const,
      role: 'user' as const,
      quoted: [[0, 10] as const],
      blocks: [{ type: 'text' as const, text: 'You are responding in the shared group' }]
    },
    {
      kind: 'message' as const,
      role: 'user' as const,
      blocks: [{ type: 'text' as const, text: NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE }]
    }
  ]
  for (const body of nonDirectBodies) {
    expect(isDirectUserJournalMessage(body)).toBe(false)
    expect(isDirectUserNativeChatMessage(toProjected(body))).toBe(false)
  }
  const directBody = {
    kind: 'message' as const,
    role: 'user' as const,
    blocks: [{ type: 'text' as const, text: '为什么会出现 NO_REPLY力量？' }]
  }
  expect(isDirectUserJournalMessage(directBody)).toBe(true)
  expect(isDirectUserNativeChatMessage(toProjected(directBody))).toBe(true)
})

it('suppresses only a single exact NO_REPLY text block outside bot answers', () => {
  const nonBotRow = {
    botAnswer: false,
    streaming: false,
    inAutomationTurn: false,
    inActingTurn: false
  }
  const exact = [{ type: 'text' as const, text: 'NO_REPLY' }]
  expect(quietBotAnswerBlocks(exact, nonBotRow)).toEqual({
    blocks: [],
    nothingToReport: true
  })
  const dirty = [{ type: 'text' as const, text: 'NO_REPLY\nfollow-up' }]
  expect(quietBotAnswerBlocks(dirty, nonBotRow)).toEqual({
    blocks: dirty,
    nothingToReport: false
  })
  const filename = [{ type: 'text' as const, text: 'NO_REPLY.md' }]
  expect(quietBotAnswerBlocks(filename, nonBotRow)).toEqual({
    blocks: filename,
    nothingToReport: false
  })
  const multiple = [
    { type: 'text' as const, text: 'NO_REPLY' },
    { type: 'text' as const, text: 'Done.' }
  ]
  expect(quietBotAnswerBlocks(multiple, nonBotRow)).toEqual({
    blocks: multiple,
    nothingToReport: false
  })
})
