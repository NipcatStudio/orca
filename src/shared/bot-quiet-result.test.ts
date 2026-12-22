import { expect, it } from 'vitest'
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
  ['<div>\n> # Intro\n    NO_REPLY', '<div>\n> # Intro'],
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

it('keeps NO_REPLY inside unclosed code blocks and inline code while streaming', () => {
  const streamingRow = {
    botAnswer: true,
    streaming: true,
    inAutomationTurn: false,
    inActingTurn: false
  }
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
