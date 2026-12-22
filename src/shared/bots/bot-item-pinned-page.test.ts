import { expect, it } from 'vitest'
import type { BotItemLinkView } from './items/bot-items'
import { botItemPinnedPage } from './bot-item-pinned-page'

it('pins the newest local html page file over later page links', () => {
  const links: BotItemLinkView[] = [
    { kind: 'url', ref: 'https://docs.example.com/start' },
    { kind: 'file', ref: 'reports/old.html' },
    { kind: 'url', ref: 'https://github.com/owner/repo/pull/7' },
    { kind: 'file', ref: 'reports/notes.md' },
    { kind: 'file', ref: 'reports/new.htm' }
  ]
  expect(botItemPinnedPage(links)).toEqual({
    kind: 'file',
    path: 'reports/new.htm',
    label: 'new.htm',
    tip: 'reports/new.htm'
  })
})

it('falls back to the newest page link when no html file is linked', () => {
  const links: BotItemLinkView[] = [
    { kind: 'file', ref: 'reports/notes.md' },
    { kind: 'url', ref: 'https://docs.example.com/guide/' },
    { kind: 'url', ref: 'https://www.github.com/owner/repo/PULL/8' }
  ]
  expect(botItemPinnedPage(links)).toEqual({
    kind: 'web',
    url: 'https://docs.example.com/guide/',
    label: 'docs.example.com/guide',
    tip: 'docs.example.com'
  })
})

it('keeps a Windows drive page file over later page links', () => {
  const links: BotItemLinkView[] = [
    { kind: 'file', ref: 'D:\\中文 空格\\主页.HTML' },
    { kind: 'url', ref: 'https://docs.example.com/start' }
  ]
  expect(botItemPinnedPage(links)).toEqual({
    kind: 'file',
    path: 'D:\\中文 空格\\主页.HTML',
    label: '主页.HTML',
    tip: 'D:\\中文 空格\\主页.HTML'
  })
})

it('skips invalid schemes, pseudo file URIs, issues, PRs and Linear pages', () => {
  const skipped: BotItemLinkView[] = [
    { kind: 'url', ref: 'javascript:void(0)' },
    { kind: 'url', ref: 'data:text/plain,hi' },
    { kind: 'url', ref: 'https://github.com/owner/repo/issues/9' },
    { kind: 'url', ref: 'https://linear.app/owner/issue/P-2/slug' },
    { kind: 'url', ref: 'https://www.github.com/owner/repo/pull/7' },
    { kind: 'url', ref: 'https://github.com/owner/repo/pull/7' },
    {
      kind: 'url',
      ref: 'https://docs.example.com/linked-issue',
      issue: { title: 'x', state: 'open' }
    },
    { kind: 'file', ref: 'https://example.com/page.html' },
    { kind: 'file', ref: 'data:text/html,page.html' },
    { kind: 'file', ref: 'file:///tmp/page.html' },
    { kind: 'file', ref: 'notes.md' }
  ]
  expect(botItemPinnedPage(skipped)).toBeNull()
  expect(
    botItemPinnedPage([{ kind: 'url', ref: 'https://docs.example.com/start' }, ...skipped])
  ).toEqual({
    kind: 'web',
    url: 'https://docs.example.com/start',
    label: 'docs.example.com/start',
    tip: 'docs.example.com'
  })
})
