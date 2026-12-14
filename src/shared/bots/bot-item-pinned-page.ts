// The one page an item pins in its top bar: its newest local .html/.htm file, else its newest page link.
import type { BotItemLinkView } from './bot-items'
import { botItemPrRefOfUrl } from './bot-items'
import { botItemFileName, botItemUrlHost } from './bot-item-link-names'

export type BotItemPinnedPage =
  | { kind: 'file'; path: string; label: string; tip: string }
  | { kind: 'web'; url: string; label: string; tip: string }

function pageFile(path: string): BotItemPinnedPage {
  return { kind: 'file', path, label: botItemFileName(path), tip: path }
}

function pageWeb(url: string): BotItemPinnedPage {
  const host = botItemUrlHost(url)
  return {
    kind: 'web',
    url,
    label: url.replace(/^https?:\/\//i, '').replace(/\/$/, ''),
    tip: host || url
  }
}

/** The newest page file link, else the newest link that is not a PR. */
export function botItemPinnedPage(links: readonly BotItemLinkView[]): BotItemPinnedPage | null {
  for (let i = links.length - 1; i >= 0; i--) {
    const link = links[i]
    if (link?.kind === 'file' && /\.html?$/i.test(link.ref)) {
      return pageFile(link.ref)
    }
  }
  for (let i = links.length - 1; i >= 0; i--) {
    const link = links[i]
    if (link?.kind === 'url' && !botItemPrRefOfUrl(link.ref)) {
      return pageWeb(link.ref)
    }
  }
  return null
}
