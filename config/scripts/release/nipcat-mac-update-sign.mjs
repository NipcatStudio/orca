// Enablement order: commit the Ed25519 SPKI PEM public key into
// src/main/updater/mac-install/nipcat/release-key.json first, then configure
// the matching NIPCAT_UPDATE_SIGNING_PRIVATE_KEY secret in GitHub Actions.
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse } from 'yaml'

export async function signRelease({ directory, version, privateKey, publicKey, minSystemVersion }) {
  if (!/^\d+\.\d+\.\d+-nipcat\.\d+$/.test(version)) {
    throw new Error('Invalid Nipcat release version')
  }
  const assetName = `Orca-${version}-arm64-mac.zip`
  const zip = join(directory, assetName)
  const stat = lstatSync(zip)
  if (!stat.isFile() || !stat.size || stat.size > 2 ** 31) {
    throw new Error('Invalid macOS ZIP')
  }
  const hash = createHash('sha512')
  for await (const chunk of createReadStream(zip)) {
    hash.update(chunk)
  }
  const sha512 = hash.digest('base64')
  const latest = parse(readFileSync(join(directory, 'latest-mac.yml'), 'utf8'))
  const archives = latest.files.filter((asset) => asset.url.endsWith('.zip'))
  const daemonProtocolVersion = latest.vendor?.daemonProtocolVersion
  if (
    latest.version !== version ||
    archives.length !== 1 ||
    archives[0].url !== assetName ||
    archives[0].sha512 !== sha512 ||
    archives[0].size !== stat.size ||
    !Number.isSafeInteger(daemonProtocolVersion) ||
    daemonProtocolVersion < 1 ||
    !/^\d+\.\d+(?:\.\d+)?$/.test(minSystemVersion)
  ) {
    throw new Error('ZIP and macOS update metadata disagree')
  }
  const key = createPrivateKey(privateKey)
  const pin = createPublicKey(publicKey)
  if (key.asymmetricKeyType !== 'ed25519' || pin.asymmetricKeyType !== 'ed25519') {
    throw new Error('Expected Ed25519 signing keys')
  }
  const payload = Buffer.from(
    JSON.stringify({
      repo: 'NipcatStudio/orca',
      tag: `v${version}`,
      version,
      arch: 'arm64',
      assetName,
      size: stat.size,
      sha512,
      minSystemVersion,
      daemonProtocolVersion
    })
  )
  const signature = sign(null, payload, key)
  if (!verify(null, payload, pin, signature)) {
    throw new Error('Signing key does not match packaged release key')
  }
  writeFileSync(
    join(directory, 'nipcat-mac-update-manifest.json'),
    JSON.stringify({
      payload: payload.toString('base64'),
      signature: signature.toString('base64')
    }),
    { flag: 'wx' }
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const privateKey = process.env.NIPCAT_UPDATE_SIGNING_PRIVATE_KEY
  if (!privateKey) {
    console.warn(
      '::warning::NIPCAT_UPDATE_SIGNING_PRIVATE_KEY is not configured; self-signed Macs require manual installation.'
    )
  } else {
    const directory = resolve('dist')
    const version = process.env.ORCA_NIPCAT_BUILD_VERSION
    if (process.env.TAG !== `v${version}`) {
      throw new Error('Nipcat release tag mismatch')
    }
    const { publicKey } = JSON.parse(
      readFileSync('src/main/updater/mac-install/nipcat/release-key.json', 'utf8')
    )
    const minSystemVersion = execFileSync(
      '/usr/bin/plutil',
      [
        '-extract',
        'LSMinimumSystemVersion',
        'raw',
        '-o',
        '-',
        join(directory, 'mac-arm64/Orca.app/Contents/Info.plist')
      ],
      { encoding: 'utf8', env: {} }
    ).trim()
    await signRelease({ directory, version, privateKey, publicKey, minSystemVersion })
  }
}
