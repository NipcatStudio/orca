import { createHash, createPublicKey, verify } from 'node:crypto'
import { constants } from 'node:fs'
import { open, unlink, type FileHandle } from 'node:fs/promises'
import { compareAppVersions } from '../../../../shared/app-lifecycle/identity/app-version'
import { LOCAL_BUILD_COMPATIBILITY_CONTRACT } from '../../../../shared/remote-runtime/orcad-distribution/local-build-compatibility-contract'
import { MAIN_RELEASE_REPO } from '../../../../shared/updater/release-channel'
import releaseKey from './release-key.json'

export const manifestName = 'nipcat-mac-update-manifest.json'
export const maxZipSize = 2 ** 31
export function isValidEd25519PublicKey(publicKey: unknown): boolean {
  if (typeof publicKey !== 'string' || !publicKey.trim()) {
    return false
  }
  try {
    return createPublicKey(publicKey).asymmetricKeyType === 'ed25519'
  } catch {
    return false
  }
}

export const releaseKeyConfigured = isValidEd25519PublicKey(releaseKey.publicKey)

export type MacManifest = {
  repo: string
  tag: string
  version: string
  arch: string
  assetName: string
  size: number
  sha512: string
  minSystemVersion: string
  daemonProtocolVersion: number
}

function decode(value: unknown, length?: number): Buffer {
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'base64')
    if (bytes.toString('base64') === value && (!length || bytes.length === length)) {
      return bytes
    }
  }
  throw new Error('Invalid manifest encoding')
}

export function verifyManifest(
  bytes: Buffer,
  version: string,
  current: string,
  publicKey = releaseKey.publicKey
): MacManifest {
  if (bytes.length > 16384) {
    throw new Error('Oversized update manifest')
  }
  const envelope = JSON.parse(bytes.toString('utf8'))
  const payload = decode(envelope.payload)
  const key = createPublicKey(publicKey)
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !verify(null, payload, key, decode(envelope.signature, 64))
  ) {
    throw new Error('Invalid Nipcat update signature')
  }
  const data: MacManifest = JSON.parse(payload.toString('utf8'))
  if (
    data.repo !== MAIN_RELEASE_REPO ||
    data.tag !== `v${version}` ||
    data.version !== version ||
    !/^\d+\.\d+\.\d+-nipcat\.\d+$/.test(version) ||
    compareAppVersions(version, current) <= 0 ||
    data.arch !== 'arm64' ||
    data.assetName !== `Orca-${version}-arm64-mac.zip` ||
    !Number.isSafeInteger(data.size) ||
    data.size <= 0 ||
    data.size > maxZipSize ||
    typeof data.minSystemVersion !== 'string' ||
    !/^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$/.test(data.minSystemVersion) ||
    !Number.isSafeInteger(data.daemonProtocolVersion) ||
    data.daemonProtocolVersion < LOCAL_BUILD_COMPATIBILITY_CONTRACT.daemonProtocolVersion
  ) {
    throw new Error('Incompatible or downgraded Nipcat release')
  }
  decode(data.sha512, 64)
  return data
}

export async function receiveArchive(
  path: string,
  data: MacManifest,
  chunks: AsyncIterable<Uint8Array>,
  progress: (percent: number) => void
): Promise<FileHandle> {
  const file = await open(
    path,
    constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600
  )
  try {
    let size = 0
    let last = 0
    for await (const chunk of chunks) {
      size += chunk.byteLength
      if (size > data.size) {
        throw new Error('ZIP exceeds signed size')
      }
      await file.writeFile(chunk)
      const percent = Math.min(99, Math.floor((size * 100) / data.size))
      if (percent > last) {
        last = percent
        progress(percent)
      }
    }
    const stat = await file.stat()
    if (size !== data.size || size !== stat.size || stat.nlink !== 1 || !stat.isFile()) {
      throw new Error('Invalid ZIP size or file')
    }
    const digest = createHash('sha512')
    for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) {
      digest.update(chunk)
    }
    if (digest.digest('base64') !== data.sha512) {
      throw new Error('ZIP SHA-512 mismatch')
    }
    return file
  } catch (error) {
    await file.close()
    await unlink(path).catch(() => undefined)
    throw error
  }
}
