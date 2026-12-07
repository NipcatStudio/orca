import { Buffer } from 'node:buffer'
import { describe, expect, it, vi } from 'vitest'
import {
  AttachmentTextSource,
  type AttachmentTextRequest
} from '../../../../src/shared/attachment-text/attachment-text-source'
import { MAX_FILE_RANGE_READ_BYTES } from '../../../../src/shared/file-content/file-range-read'
import {
  loadMobileChatAttachmentHtml,
  MOBILE_CHAT_ATTACHMENT_HTML_MAX_BYTES
} from './mobile-chat-attachment-html'

const TEST_SNAPSHOT = 'a'.repeat(64)

function createBytesSource(bytes: Uint8Array, path = '/tmp/report.html') {
  const requests: AttachmentTextRequest[] = []
  const read = vi.fn(async (request: AttachmentTextRequest) => {
    requests.push(request)
    const slice = bytes.subarray(request.offset, request.offset + request.length)
    return {
      snapshot: TEST_SNAPSHOT,
      size: bytes.length,
      contentBase64: Buffer.from(slice).toString('base64'),
      bytesRead: slice.length,
      eof: request.offset + slice.length === bytes.length
    }
  })
  return {
    source: new AttachmentTextSource(path, read),
    read,
    requests
  }
}

describe('loadMobileChatAttachmentHtml', () => {
  it('loads valid UTF-8 HTML and empty HTML attachments', async () => {
    const html = '<!doctype html><html><body><h1>Hello</h1></body></html>'
    const valid = createBytesSource(Buffer.from(html, 'utf8'))
    await expect(loadMobileChatAttachmentHtml(valid.source)).resolves.toEqual({
      kind: 'ready',
      html
    })

    const empty = createBytesSource(new Uint8Array(0))
    await expect(loadMobileChatAttachmentHtml(empty.source)).resolves.toEqual({
      kind: 'ready',
      html: ''
    })
  })

  it('loads multi-chunk HTML up to 512 KiB including split multi-byte UTF-8 sequences', async () => {
    // Place the 3-byte UTF-8 sequence for "你" (0xe4, 0xbd, 0xa0) across the 256 KiB boundary.
    const head = Buffer.from('<!doctype html><html><body>', 'utf8')
    const tail = Buffer.from('</body></html>', 'utf8')
    const charBytes = Buffer.from('你', 'utf8')
    const padBeforeBoundary = MAX_FILE_RANGE_READ_BYTES - 1 - head.length
    const totalLength = MOBILE_CHAT_ATTACHMENT_HTML_MAX_BYTES
    const padAfterChar =
      totalLength - head.length - padBeforeBoundary - charBytes.length - tail.length
    const buffer = Buffer.concat([
      head,
      Buffer.alloc(padBeforeBoundary, 0x61),
      charBytes,
      Buffer.alloc(padAfterChar, 0x62),
      tail
    ])
    expect(buffer.length).toBe(MOBILE_CHAT_ATTACHMENT_HTML_MAX_BYTES)

    const { source, requests } = createBytesSource(buffer)
    const result = await loadMobileChatAttachmentHtml(source)
    expect(result).toEqual({
      kind: 'ready',
      html: buffer.toString('utf8')
    })
    expect(requests).toHaveLength(2)
  })

  it('rejects > 512 KiB HTML after the first chunk and skips reads when size is already known', async () => {
    const oversized = Buffer.alloc(MOBILE_CHAT_ATTACHMENT_HTML_MAX_BYTES + 1, 0x61)
    const fresh = createBytesSource(oversized)
    await expect(loadMobileChatAttachmentHtml(fresh.source)).resolves.toEqual({
      kind: 'too-large',
      totalBytes: MOBILE_CHAT_ATTACHMENT_HTML_MAX_BYTES + 1
    })
    expect(fresh.requests).toHaveLength(1)

    const known = createBytesSource(oversized)
    known.source.size = oversized.length
    await expect(loadMobileChatAttachmentHtml(known.source)).resolves.toEqual({
      kind: 'too-large',
      totalBytes: oversized.length
    })
    expect(known.requests).toHaveLength(0)
  })

  it('rejects HTML containing NUL bytes in the first or second chunk', async () => {
    const firstChunkNul = Buffer.from('<html>\0<body>hi</body></html>', 'utf8')
    const first = createBytesSource(firstChunkNul)
    await expect(loadMobileChatAttachmentHtml(first.source)).resolves.toEqual({
      kind: 'invalid'
    })

    const secondChunkNul = Buffer.alloc(MAX_FILE_RANGE_READ_BYTES + 32, 0x61)
    secondChunkNul[MAX_FILE_RANGE_READ_BYTES + 10] = 0
    const second = createBytesSource(secondChunkNul)
    await expect(loadMobileChatAttachmentHtml(second.source)).resolves.toEqual({
      kind: 'invalid'
    })
  })

  it('rejects invalid UTF-8 byte sequences and truncated trailing UTF-8 bytes', async () => {
    const invalidSeq = Uint8Array.from([0x3c, 0x68, 0xff, 0xfe, 0x3e])
    const invalid = createBytesSource(invalidSeq)
    await expect(loadMobileChatAttachmentHtml(invalid.source)).resolves.toEqual({
      kind: 'invalid'
    })

    const truncatedTrailing = Uint8Array.from([0x3c, 0x70, 0x3e, 0xe4, 0xbd])
    const truncated = createBytesSource(truncatedTrailing)
    await expect(loadMobileChatAttachmentHtml(truncated.source)).resolves.toEqual({
      kind: 'invalid'
    })
  })

  it('returns an error result when reading throws', async () => {
    const source = new AttachmentTextSource('/tmp/broken.html', async () => {
      throw new Error('Connection changed. Retry to reopen the attachment.')
    })
    await expect(loadMobileChatAttachmentHtml(source)).resolves.toEqual({
      kind: 'error',
      message: 'Connection changed. Retry to reopen the attachment.'
    })
  })
})
