import type { AttachmentTextSource } from '../../../../src/shared/attachment-text/attachment-text-source'
import { MAX_FILE_RANGE_READ_BYTES } from '../../../../src/shared/file-content/file-range-read'

export const MOBILE_CHAT_ATTACHMENT_HTML_MAX_BYTES = 512 * 1024

export type MobileChatAttachmentHtmlResult =
  | { kind: 'ready'; html: string }
  | { kind: 'too-large'; totalBytes: number }
  | { kind: 'invalid' }
  | { kind: 'error'; message: string }

/** Load bounded UTF-8 HTML text from a chat attachment source without unbounded reads. */
export async function loadMobileChatAttachmentHtml(
  source: AttachmentTextSource,
  maxBytes: number = MOBILE_CHAT_ATTACHMENT_HTML_MAX_BYTES
): Promise<MobileChatAttachmentHtmlResult> {
  try {
    source.assertCurrent()
    if (source.size !== null && source.size > maxBytes) {
      return { kind: 'too-large', totalBytes: source.size }
    }
    if (source.size === 0) {
      return { kind: 'ready', html: '' }
    }
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const parts: string[] = []
    let offset = 0
    while (true) {
      const remaining = maxBytes - offset
      if (remaining <= 0) {
        return { kind: 'too-large', totalBytes: source.size ?? offset }
      }
      const length = Math.min(MAX_FILE_RANGE_READ_BYTES, remaining)
      const { bytes, eof } = await source.chunk(offset, length)
      source.assertCurrent()
      if (source.size !== null && source.size > maxBytes) {
        return { kind: 'too-large', totalBytes: source.size }
      }
      if (offset + bytes.length > maxBytes) {
        return { kind: 'too-large', totalBytes: source.size ?? offset + bytes.length }
      }
      if (bytes.includes(0)) {
        return { kind: 'invalid' }
      }
      const decoded = decoder.decode(bytes, { stream: true })
      if (decoded.includes('\0')) {
        return { kind: 'invalid' }
      }
      parts.push(decoded)
      offset += bytes.length
      if (eof) {
        break
      }
    }
    const trailing = decoder.decode()
    if (trailing.includes('\0')) {
      return { kind: 'invalid' }
    }
    parts.push(trailing)
    source.assertCurrent()
    return { kind: 'ready', html: parts.join('') }
  } catch (cause) {
    if (cause instanceof TypeError) {
      return { kind: 'invalid' }
    }
    return {
      kind: 'error',
      message: cause instanceof Error ? cause.message : 'Unable to open attachment. Try again.'
    }
  }
}
