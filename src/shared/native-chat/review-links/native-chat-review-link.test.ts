import { describe, expect, it } from 'vitest'
import {
  NATIVE_CHAT_REVIEW_LINK_MAX_LENGTH,
  parseNativeChatReviewLink
} from './native-chat-review-link'

describe('parseNativeChatReviewLink', () => {
  it('parses valid jump, launch, and panel links including review:// alias', () => {
    const jump = parseNativeChatReviewLink(
      'orca-review://jump?project=demoapp&kind=play-stage&stage=qa-combat&commit=abc1234&camera=-300,0,120.5&line=42'
    )
    expect(jump).toEqual({
      uri: 'orca-review://jump?project=demoapp&kind=play-stage&stage=qa-combat&commit=abc1234&camera=-300%2C0%2C120.5&line=42',
      scheme: 'orca-review',
      verb: 'jump',
      params: {
        project: 'demoapp',
        kind: 'play-stage',
        stage: 'qa-combat',
        commit: 'abc1234',
        camera: '-300,0,120.5',
        line: '42'
      },
      project: 'demoapp',
      kind: 'play-stage',
      stage: 'qa-combat',
      commit: 'abc1234',
      camera: [-300, 0, 120.5],
      line: 42
    })

    const alias = parseNativeChatReviewLink('review://launch?project=demoapp&build=1042&app=Client')
    expect(alias).toMatchObject({
      scheme: 'review',
      verb: 'launch',
      project: 'demoapp',
      build: '1042',
      app: 'Client',
      uri: 'orca-review://launch?project=demoapp&build=1042&app=Client'
    })

    const panel = parseNativeChatReviewLink('orca-review://panel')
    expect(panel).toEqual({
      uri: 'orca-review://panel',
      scheme: 'orca-review',
      verb: 'panel',
      params: {}
    })
  })

  it('rejects oversized links, unknown verbs, unknown keys, and structural anomalies', () => {
    expect(parseNativeChatReviewLink(undefined)).toBeNull()
    expect(parseNativeChatReviewLink('')).toBeNull()
    expect(
      parseNativeChatReviewLink(
        `orca-review://jump?target=${'a'.repeat(NATIVE_CHAT_REVIEW_LINK_MAX_LENGTH)}`
      )
    ).toBeNull()
    expect(parseNativeChatReviewLink('orca-review://exec?target=qa')).toBeNull()
    expect(parseNativeChatReviewLink('orca-review://jump?cmd=whoami')).toBeNull()
    expect(parseNativeChatReviewLink('orca-review://jump?stage=a&stage=b')).toBeNull()
    expect(parseNativeChatReviewLink('orca-review://user@host/jump?stage=a')).toBeNull()
    expect(parseNativeChatReviewLink('orca-review://jump/extra?stage=a')).toBeNull()
    expect(parseNativeChatReviewLink('orca-review://jump?stage=a#frag')).toBeNull()
    expect(parseNativeChatReviewLink('orca-review://jump?stage=%ZZ')).toBeNull()
  })

  it('rejects shell metacharacters, path traversal, flag injection, and bad typed fields', () => {
    const malicious = [
      'orca-review://jump?target=/Game/Map;rm+-rf',
      'orca-review://jump?target=$(calc.exe)',
      'orca-review://jump?target=${HOME}',
      'orca-review://jump?target=%24(whoami)',
      'orca-review://jump?target=foo%26%26bar',
      'orca-review://jump?target=/Game/../Secret',
      'orca-review://jump?target=/Game/%2e%2e/Secret',
      'orca-review://jump?target=foo\\bar',
      'orca-review://jump?commit=--upload-pack=evil',
      'orca-review://jump?stage=-evil',
      'orca-review://jump?line=0',
      'orca-review://jump?line=abc',
      'orca-review://jump?camera=1,2',
      'orca-review://jump?camera=1,2,NaN',
      'orca-review://jump?stage=qa\u0000combat',
      'orca-review://jump?stage=测试'
    ]
    for (const uri of malicious) {
      expect(parseNativeChatReviewLink(uri)).toBeNull()
    }
  })
})
