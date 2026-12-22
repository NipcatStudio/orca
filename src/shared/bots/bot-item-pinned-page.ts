// The one page an item pins in its top bar: its newest local .html/.htm file, else its newest http(s) page link.
import type { BotItemLinkView } from './items/bot-items'
import { botItemFileName, botItemUrlHost } from './items/bot-item-link-names'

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

/** A local page file: not a URI such as https:, file: or data:; Windows drive paths are files. */
function isLocalPageFile(path: string): boolean {
  if (!/\.html?$/i.test(path)) {
    return false
  }
  if (/^[a-zA-Z]:[\\/]/.test(path)) {
    return true
  }
  return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path)
}

/** A web page link: only http(s), and never a PR/issue page the link chips list themselves. */
function isWebPageLink(link: Extract<BotItemLinkView, { kind: 'url' }>): boolean {
  if (link.issue) {
    return false
  }
  let parsed: URL
  try {
    parsed = new URL(link.ref)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
  if (host === 'github.com' && /^\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/\d+/i.test(parsed.pathname)) {
    return false
  }
  if (host === 'linear.app' && /^\/[^/]+\/issue\/[A-Za-z0-9]+-\d+/i.test(parsed.pathname)) {
    return false
  }
  return true
}

/** The newest local page file link, else the newest web page link. */
export function botItemPinnedPage(links: readonly BotItemLinkView[]): BotItemPinnedPage | null {
  for (let i = links.length - 1; i >= 0; i--) {
    const link = links[i]
    if (link?.kind === 'file' && isLocalPageFile(link.ref)) {
      return pageFile(link.ref)
    }
  }
  for (let i = links.length - 1; i >= 0; i--) {
    const link = links[i]
    if (link?.kind === 'url' && isWebPageLink(link)) {
      return pageWeb(link.ref)
    }
  }
  return null
}
