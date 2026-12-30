import { createHash, createPublicKey, verify } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { git } from './nipcat-sync-replay.mjs'

export const macManifestAsset = 'nipcat-mac-update-manifest.json'
const keyFile = 'src/main/updater/mac-install/nipcat/release-key.json'

export function macPolicy(tag, revision = `refs/tags/${tag}^{commit}`) {
  if (!/^v\d+\.\d+\.\d+-nipcat\.\d+$/.test(tag)) {
    throw new Error('Expected a versioned Nipcat release tag.')
  }
  if (!git('ls-tree', '--name-only', revision, '--', keyFile)) {
    return { requireManifest: false }
  }
  const { publicKey } = JSON.parse(git('show', `${revision}:${keyFile}`))
  if (publicKey === '' || publicKey === null) {
    return { requireManifest: false }
  }
  if (typeof publicKey !== 'string' || createPublicKey(publicKey).asymmetricKeyType !== 'ed25519') {
    throw new Error('Invalid tagged release key')
  }
  return { requireManifest: true, publicKey }
}

export async function digest(path, algorithm = 'sha256') {
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk)
  }
  return algorithm === 'sha512' ? hash.digest('base64') : `sha256:${hash.digest('hex')}`
}

function decode(value, length) {
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value || (length && bytes.length !== length)) {
    throw new Error('Invalid manifest encoding')
  }
  return bytes
}

export async function verifyMacAssets(files, tag, publicKey, read = (file) => readFile(file.path)) {
  const get = (name) => files.find((file) => file.name === name)
  async function metadata(name, limit) {
    const file = get(name)
    if (!file || file.size > limit) {
      throw new Error(`Invalid ${name}`)
    }
    const bytes = await read(file)
    if (bytes.length !== file.size) {
      throw new Error(`Truncated ${name}`)
    }
    return bytes.toString('utf8')
  }
  const envelope = JSON.parse(await metadata(macManifestAsset, 16384))
  const payload = decode(envelope.payload)
  const key = createPublicKey(publicKey)
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !verify(null, payload, key, decode(envelope.signature, 64))
  ) {
    throw new Error('Invalid Nipcat update signature')
  }
  const signed = JSON.parse(payload.toString('utf8'))
  const { parse } = await import('yaml')
  const latest = parse(await metadata('latest-mac.yml', 65536), { maxAliasCount: 0 })
  const archives = latest.files.filter((asset) => asset.url.endsWith('.zip'))
  const version = tag.slice(1)
  const name = `Orca-${version}-arm64-mac.zip`
  const zip = get(name)
  if (
    signed.repo !== 'NipcatStudio/orca' ||
    signed.tag !== tag ||
    signed.version !== version ||
    signed.arch !== 'arm64' ||
    signed.assetName !== name ||
    latest.version !== version ||
    archives.length !== 1 ||
    archives[0].url !== name ||
    archives[0].sha512 !== signed.sha512 ||
    !Number.isSafeInteger(signed.size) ||
    signed.size <= 0 ||
    signed.size > 2 ** 31 ||
    archives[0].size !== signed.size ||
    zip?.size !== signed.size ||
    !Number.isSafeInteger(signed.daemonProtocolVersion) ||
    signed.daemonProtocolVersion < 1 ||
    latest.vendor?.daemonProtocolVersion !== signed.daemonProtocolVersion ||
    typeof signed.minSystemVersion !== 'string' ||
    !/^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$/.test(signed.minSystemVersion)
  ) {
    throw new Error('Signed macOS assets disagree with release metadata')
  }
  decode(signed.sha512, 64)
  if (zip.path && (await digest(zip.path, 'sha512')) !== signed.sha512) {
    throw new Error('Local ZIP digest mismatch')
  }
  for (const file of files) {
    if (file.name === macManifestAsset) {
      continue
    }
    const actual = file.path ? await digest(file.path) : file.digest
    if (!actual || actual !== signed.assetDigests?.[file.name]) {
      throw new Error(`Mismatched build asset: ${file.name}`)
    }
  }
}
