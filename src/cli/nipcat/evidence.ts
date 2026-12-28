import type { FileHandle } from 'node:fs/promises'
import type { HandlerContext } from '../dispatch/dispatch'
import { invalid, option, positive } from './inputs'
import { localFile, rootPath } from './evidence-paths'
import { openGit, status, committedFile, revision, diff } from './evidence-git'

const ceiling = 32768

// Scan forward for source and backward for logs, retaining only the publishable end.
async function lines(source: FileHandle | Buffer, first: number, last: number, tail = false) {
  const size = Buffer.isBuffer(source) ? source.length : (await source.stat()).size
  let cursor = tail ? size : 0
  let line = 1
  let bytes = 0
  const sample = Buffer.alloc(ceiling)
  let used = 0
  while ((tail ? cursor > 0 : cursor < size) && line <= last) {
    const length = Math.min(65536, tail ? cursor : size - cursor)
    const position = tail ? cursor - length : cursor
    const chunk = Buffer.isBuffer(source)
      ? source.subarray(position, position + length)
      : Buffer.allocUnsafe(length)
    if (
      !Buffer.isBuffer(source) &&
      (await source.read(chunk, 0, length, position)).bytesRead !== length
    ) {
      invalid('Evidence changed while reading')
    }
    let begin = line >= first ? 0 : length
    let end = length
    if (tail) {
      for (let i = length - 1; i >= 0; i--) {
        if (chunk[i] === 10 && position + i !== size - 1 && ++line > last) {
          begin = i + 1
          break
        }
      }
    } else {
      for (let i = 0; i < length; i++) {
        if (chunk[i] !== 10) {
          continue
        }
        line++
        if (line === first) {
          begin = i + 1
        }
        if (line > last) {
          end = i + 1
          break
        }
      }
    }
    const part = chunk.subarray(begin, end)
    bytes += part.length
    if (used < ceiling) {
      const count = Math.min(part.length, ceiling - used)
      const offset = tail ? part.length - count : 0
      part.copy(sample, tail ? ceiling - used - count : used, offset, offset + count)
      used += count
    }
    cursor += tail ? -length : length
  }
  const selected = tail ? sample.subarray(ceiling - used) : sample.subarray(0, used)
  return { text: selected.toString('utf8'), bytes }
}

type Evidence = {
  rev?: string
  status?: Awaited<ReturnType<typeof status>>
  file?: string
  log?: string
  diff?: string
}

function bounded(data: Evidence, totalBytes: number, limit: number) {
  const output = { totalBytes, truncated: false, ...data }
  const encode = () => `${JSON.stringify(output)}\n`
  const fits = () => Buffer.byteLength(encode()) <= limit
  if (fits() && totalBytes <= limit) {
    return encode()
  }
  output.truncated = true
  // Include JSON quoting, metadata and the trailing newline in the wire budget.
  for (const key of ['diff', 'file', 'log'] as const) {
    const text = output[key]
    if (!text) {
      continue
    }
    const chars = Array.from(key === 'log' ? text.slice(-limit) : text.slice(0, limit))
    let lo = 0,
      hi = chars.length
    const keep = (n: number) =>
      key === 'log' ? chars.slice(chars.length - n).join('') : chars.slice(0, n).join('')
    while (lo < hi) {
      const n = Math.ceil((lo + hi) / 2)
      output[key] = keep(n)
      if (fits()) {
        lo = n
      } else {
        hi = n - 1
      }
    }
    output[key] = keep(lo)
    if (fits()) {
      return encode()
    }
    delete output[key]
  }
  if (output.status) {
    const modules = output.status.submodules
    while (modules.length && !fits()) {
      modules.length = Math.floor(modules.length / 2)
    }
    if (fits()) {
      return encode()
    }
    delete output.status
  }
  if (!fits()) {
    delete output.rev
  }
  return encode()
}

export async function peek(ctx: HandlerContext) {
  const { flags } = ctx
  const limit = Math.min(positive(flags, 'max-bytes', 12288), ceiling)
  if (limit < 48) {
    invalid('At least 48 bytes are required for JSON metadata')
  }
  const ref = option(flags, 'rev')
  const range = option(flags, 'diff')
  const path = option(flags, 'file')
  const log = option(flags, 'log-file')
  if (!path && (flags.has('start') || flags.has('end'))) {
    invalid('Line numbers require --file')
  }
  if (!log && flags.has('tail')) {
    invalid('--tail requires --log-file')
  }
  const root = await rootPath(ctx)
  const git = await openGit(root)
  const data: Evidence = {}
  let total = 0
  if (ref) {
    data.rev = await revision(git, ref)
    total += Buffer.byteLength(data.rev)
  }
  if (flags.has('status') || (!path && !log && !range && !ref)) {
    data.status = await status(root, git)
    total += Buffer.byteLength(JSON.stringify(data.status))
  }
  if (path) {
    const first = positive(flags, 'start'),
      last = positive(flags, 'end')
    if (last < first) {
      invalid('Expected --end >= --start')
    }
    const source = data.rev
      ? Buffer.from(await committedFile(git, data.rev, path))
      : await localFile(root, path)
    try {
      const part = await lines(source, first, last)
      total += part.bytes
      data.file = part.text
    } finally {
      if (!Buffer.isBuffer(source)) {
        await source.close()
      }
    }
  }
  if (log) {
    const tail = positive(flags, 'tail')
    const file = await localFile(root, log, true)
    try {
      const part = await lines(file, 1, tail, true)
      total += part.bytes
      data.log = part.text
    } finally {
      await file.close()
    }
  }
  if (range) {
    data.diff = await diff(git, range)
    total += Buffer.byteLength(data.diff)
  }
  return bounded(data, total, limit)
}
