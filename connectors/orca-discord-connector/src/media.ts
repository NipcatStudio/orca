import { createHash } from 'node:crypto'
import { mkdir, realpath, readFile, writeFile, lstat } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { trustedLink } from './markdown.ts'
import { audioTypes, canonicalAudioType, matchesAudio } from './audio.ts'

export const MAX_BYTES = 8 * 1024 * 1024
const maxBytes = (type: string) => (type.startsWith('audio/') ? 25 * 1024 * 1024 : MAX_BYTES)
export const hash = (input: string | Buffer) => createHash('sha256').update(input).digest('hex')
const mime: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip',
  ...audioTypes,
  '.mp4': 'video/mp4'
}
const binary = 'application/octet-stream'
const accepted = new Set([...Object.values(mime), binary])
export type Attachment = {
  type?: string
  id: string
  name: string | null
  url: string
  contentType?: string | null
  size: number
}
export type Media = {
  id: string
  name: string
  url: string
  mimeType: string
  messageId: string
  parentId: string
  reason?: string
}
export function filename(raw: string) {
  const name = basename(raw.replaceAll('\\', '/').replace(/[\p{Cc}<>:"|?*]/gu, ''))
    .replace(/^\.+|[. ]+$/g, '')
    .slice(-150)
  return name || 'attachment'
}
const normalize = (type: string | null | undefined) => {
  const value = type?.split(';')[0].trim().toLowerCase() || ''
  return value === 'image/jpg' ? 'image/jpeg' : canonicalAudioType(value)
}
export function describe(file: Attachment, messageId: string, parentId: string): Media {
  const name = filename(file.name ?? '')
  const inferred = mime[extname(name).toLowerCase()]
  const declared = normalize(file.contentType)
  const inferredImage = !!inferred?.startsWith('image/')
  const audio = inferred?.startsWith('audio/') || declared.startsWith('audio/')
  const audioName = name
    .toLowerCase()
    .split('.')
    .slice(1)
    .some((part) => audioTypes[`.${part}`])
  const mimeType =
    (inferredImage || audio) && inferred && (!declared || declared === binary)
      ? inferred
      : declared || inferred || binary
  let reason: string | undefined
  if (!trustedLink(file.url, true)) {
    reason = 'untrusted URL'
  } else if (
    !accepted.has(mimeType) ||
    (audio && (mimeType !== inferred || file.name !== name)) ||
    (audioName && /\.(?:exe|cmd|bat|scr|com|js|ps1|lnk|vbs|msi)(?:\.|$)/i.test(name)) ||
    (inferredImage &&
      mimeType !== inferred &&
      !(mimeType.startsWith('image/') && accepted.has(mimeType)))
  ) {
    reason = 'unsupported type'
  } else if (audio && (!Number.isSafeInteger(file.size) || file.size < 1)) {
    reason = 'invalid size'
  } else if (file.size > maxBytes(mimeType)) {
    reason = `over ${String(maxBytes(mimeType) / 1024 / 1024)} MiB`
  }
  return { id: file.id, name, url: file.url, mimeType, messageId, parentId, reason }
}

export async function containedFile(root: string, name: string) {
  if ((await lstat(root)).isSymbolicLink()) {
    throw new Error('Invalid cache root')
  }
  const base = await realpath(root)
  const path = join(base, name)
  if (
    name !== filename(name) ||
    dirname(path) !== base ||
    (await lstat(path)).isSymbolicLink() ||
    dirname(await realpath(path)) !== base
  ) {
    throw new Error('Invalid cache file')
  }
  return path
}

const brands: Record<string, string> = {
  avif: 'image/avif',
  avis: 'image/avif',
  heic: 'image/heic',
  heix: 'image/heic',
  hevc: 'image/heic',
  hevx: 'image/heic',
  mif1: 'image/heif',
  msf1: 'image/heif'
}
export function detectImage(b: Buffer) {
  if (b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    return 'image/png'
  }
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) {
    return 'image/jpeg'
  }
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp'
  }
  if (/^GIF8[79]a/.test(b.toString('ascii', 0, 6))) {
    return 'image/gif'
  }
  if (b[0] === 0x42 && b[1] === 0x4d) {
    return 'image/bmp'
  }
  if (b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp') {
    return brands[b.toString('ascii', 8, 12)] ?? null
  }
  return null
}
export class Downloads {
  root: string
  request: typeof fetch
  timeout: number
  pending = new Map<string, Promise<string | null>>()
  constructor(root: string, request = fetch, timeout = 12000) {
    this.root = root
    this.request = request
    this.timeout = timeout
  }
  async load(media: Media) {
    if (media.reason || !trustedLink(media.url, true) || !accepted.has(media.mimeType)) {
      return null
    }
    const key = hash(`${media.mimeType}:${media.url}`)
    const hit = this.pending.get(key)
    if (hit) {
      return hit
    }
    const job = this.download(media).catch(() => null)
    this.pending.set(key, job)
    const path = await job
    if (this.pending.size > 256) {
      this.pending.delete(this.pending.keys().next().value ?? key)
    }
    if (!path) {
      this.pending.delete(key)
    }
    return path
  }
  async download(media: Media) {
    const res = await this.request(media.url, {
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeout)
    })
    const type = normalize(res.headers.get('content-type'))
    const limit = maxBytes(media.mimeType)
    const sameImage =
      !!type &&
      type.startsWith('image/') &&
      media.mimeType.startsWith('image/') &&
      accepted.has(type)
    if (
      !res.ok ||
      !res.body ||
      Number(res.headers.get('content-length')) > limit ||
      (type && type !== binary && type !== media.mimeType && !sameImage)
    ) {
      await res.body?.cancel()
      return null
    }
    const pieces: Uint8Array[] = []
    let size = 0
    for await (const piece of res.body) {
      size += piece.byteLength
      if (size > limit) {
        return null
      }
      pieces.push(piece)
    }
    const data = Buffer.concat(pieces)
    if (
      !size ||
      (media.mimeType.startsWith('image/') && !detectImage(data)) ||
      (media.mimeType.startsWith('audio/') && !matchesAudio(data, media.mimeType))
    ) {
      return null
    }
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    if ((await lstat(this.root)).isSymbolicLink()) {
      return null
    }
    const name = hash(data)
    try {
      await writeFile(join(this.root, name), data, { flag: 'wx', mode: 0o600 })
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) {
        throw e
      }
    }
    const path = await containedFile(this.root, name)
    return hash(await readFile(path)) === name ? path : null
  }
}
