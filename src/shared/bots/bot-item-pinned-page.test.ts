import { expect, it } from 'vitest'
import type { BotItemLinkView } from './bot-items'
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
    { kind: 'url', ref: 'https://github.com/owner/repo/pull/8' }
  ]
  expect(botItemPinnedPage(links)).toEqual({
    kind: 'web',
    url: 'https://docs.example.com/guide/',
    label: 'docs.example.com/guide',
    tip: 'docs.example.com'
  })
})

it('pins nothing when no link is a page', () => {
  expect(botItemPinnedPage([])).toBeNull()
  expect(
    botItemPinnedPage([
      { kind: 'file', ref: 'notes.md' },
      { kind: 'url', ref: 'https://github.com/owner/repo/pull/4' }
    ])
  ).toBeNull()
})
