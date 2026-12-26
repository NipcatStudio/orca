import { statfs, type FileHandle } from 'node:fs/promises'
import { mkdir, open, realpath, symlink } from '../../../filesystem/asar-transparent-fs'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { crc32, createInflateRaw } from 'node:zlib'

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const invalid = (): never => {
  throw new Error('Unsafe or malformed update ZIP')
}

function checkExtraFields(bytes: Buffer): void {
  let offset = 0
  while (offset < bytes.length) {
    if (bytes.length - offset < 4) {
      invalid()
    }
    const tag = bytes.readUInt16LE(offset)
    offset += 4 + bytes.readUInt16LE(offset + 2)
    if (offset > bytes.length || ![0x5455, 0x7875, 0x7855, 0x5855, 0x000a, 0x7075].includes(tag)) {
      invalid()
    }
  }
}

async function read(file: FileHandle, offset: number, size: number): Promise<Buffer> {
  const bytes = Buffer.alloc(size)
  if (offset < 0 || (await file.read(bytes, 0, size, offset)).bytesRead !== size) {
    invalid()
  }
  return bytes
}

async function* compressed(
  file: FileHandle,
  position: number,
  length: number
): AsyncGenerator<Buffer> {
  while (length > 0) {
    const chunk = await read(file, position, Math.min(length, 128 * 1024))
    yield chunk
    position += chunk.length
    length -= chunk.length
  }
}

export async function extractBundle(
  file: FileHandle,
  root: string,
  signal?: AbortSignal
): Promise<string> {
  const { size } = await file.stat()
  const end = await read(file, size - 22, 22)
  const count = end.readUInt16LE(10)
  const offset = end.readUInt32LE(16)
  const length = end.readUInt32LE(12)
  if (
    end.readUInt32LE() !== 0x06054b50 ||
    end.readUInt32LE(4) ||
    end.readUInt16LE(20) ||
    !count ||
    count === 65535 ||
    count !== end.readUInt16LE(8) ||
    length > 32 * 1024 ** 2 ||
    offset + length !== size - 22
  ) {
    invalid()
  }
  const directory = await read(file, offset, length)
  const names = new Map<string, string>()
  const entries = new Set<string>()
  const links = new Map<string, string>()
  let cursor = 0
  let total = 0
  await mkdir(root, { mode: 0o700 })
  const fs = await statfs(root)
  const limit = Math.min(6 * 1024 ** 3, fs.bavail * fs.bsize - 256 * 1024 ** 2)
  for (let index = 0; index < count; index++) {
    signal?.throwIfAborted()
    const header = directory.subarray(cursor)
    const flags = header.readUInt16LE(8)
    const method = header.readUInt16LE(10)
    const packed = header.readUInt32LE(20)
    const unpacked = header.readUInt32LE(24)
    const nameSize = header.readUInt16LE(28)
    const mode = header.readUInt16LE(40)
    const kind = mode & 0o170000
    const start = header.readUInt32LE(42)
    const raw = header.subarray(46, 46 + nameSize)
    cursor += 46 + nameSize + header.readUInt16LE(30) + header.readUInt16LE(32)
    total += unpacked
    if (
      header.readUInt32LE() !== 0x02014b50 ||
      flags & ~0x80e ||
      ![0, 8].includes(method) ||
      cursor > length ||
      total > limit ||
      nameSize > 1024 ||
      unpacked > 2 ** 31 ||
      unpacked > packed * 300 + 1048576 ||
      (method === 0 && packed !== unpacked) ||
      ![0, 0o100000, 0o040000, 0o120000].includes(kind)
    ) {
      invalid()
    }
    checkExtraFields(header.subarray(46 + nameSize, 46 + nameSize + header.readUInt16LE(30)))
    const name = decoder.decode(raw)
    const folder = name.endsWith('/')
    const parts = (folder ? name.slice(0, -1) : name).split('/')
    if (
      parts[0] !== 'Orca.app' ||
      parts.length > 80 ||
      parts.some((part) => !part || part === '.' || part === '..' || /[\0\\:]/.test(part)) ||
      parts.slice(0, -1).some((part) => part.toLowerCase().endsWith('.asar')) ||
      (kind && folder !== (kind === 0o040000)) ||
      (folder && unpacked) ||
      (kind === 0o120000 && unpacked > 1024)
    ) {
      invalid()
    }
    let prefix = ''
    for (const part of parts) {
      prefix += `/${part}`
      const folded = prefix.normalize('NFD').toUpperCase().toLowerCase()
      if (names.has(folded) && names.get(folded) !== prefix) {
        invalid()
      }
      names.set(folded, prefix)
    }
    if (entries.has(prefix)) {
      invalid()
    }
    entries.add(prefix)
    const local = await read(file, start, 30 + nameSize)
    const position = start + local.length + local.readUInt16LE(28)
    if (
      local.readUInt32LE() !== 0x04034b50 ||
      local.readUInt16LE(6) !== flags ||
      local.readUInt16LE(8) !== method ||
      local.readUInt16LE(26) !== nameSize ||
      !local.subarray(30).equals(raw) ||
      position + packed > offset
    ) {
      invalid()
    }
    if (local.readUInt16LE(28)) {
      checkExtraFields(await read(file, start + local.length, local.readUInt16LE(28)))
    }
    const target = join(root, ...parts)
    await mkdir(folder ? target : dirname(target), { recursive: true, mode: 0o755 })
    if (folder) {
      continue
    }
    const output = kind === 0o120000 ? null : await open(target, 'wx', mode & 0o111 ? 0o755 : 0o644)
    try {
      const source = Readable.from(compressed(file, position, packed))
      const stream = method === 0 ? source : source.pipe(createInflateRaw())
      source.on('error', (error) => stream.destroy(error))
      let written = 0
      let checksum = 0
      const chunks: Buffer[] = []
      for await (const chunk of stream) {
        signal?.throwIfAborted()
        written += chunk.length
        if (written > unpacked) {
          invalid()
        }
        checksum = crc32(chunk, checksum)
        if (output) {
          await output.writeFile(chunk)
        } else {
          chunks.push(chunk)
        }
      }
      if (written !== unpacked || checksum !== header.readUInt32LE(16)) {
        invalid()
      }
      if (!output) {
        links.set(parts.join('/'), decoder.decode(Buffer.concat(chunks)))
      }
    } finally {
      await output?.close()
    }
  }
  if (cursor !== length) {
    invalid()
  }
  for (const [name, target] of links) {
    const resolved = name.split('/').slice(0, -1)
    const pending = target.split('/')
    let hops = 0
    while (pending.length) {
      const part = pending.shift()!
      if (!part || /[\0\\:]/.test(part)) {
        invalid()
      }
      if (part === '.') {
        continue
      }
      if (part === '..') {
        if (resolved.length < 2) {
          invalid()
        }
        resolved.pop()
      } else {
        resolved.push(part)
        const canonical = resolved.join('/')
        if (
          names.get(`/${canonical}`.normalize('NFD').toUpperCase().toLowerCase()) !==
          `/${canonical}`
        ) {
          invalid()
        }
        const next = links.get(canonical)
        if (next !== undefined) {
          if (++hops > 32) {
            invalid()
          }
          resolved.pop()
          pending.unshift(...next.split('/'))
        }
      }
    }
    if (name.startsWith(`${resolved.join('/')}/`)) {
      invalid()
    }
    await symlink(target, join(root, name))
  }
  const app = join(root, 'Orca.app')
  const realApp = await realpath(app)
  for (const name of links.keys()) {
    if (!(await realpath(join(root, name))).startsWith(`${realApp}/`)) {
      invalid()
    }
  }
  return app
}
