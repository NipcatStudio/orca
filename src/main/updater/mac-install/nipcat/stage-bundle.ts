import { access, lstat, mkdtemp, open, statfs, unlink } from 'node:fs/promises'
import { readdirWithFileTypes, rm } from '../../../filesystem/asar-transparent-fs'
import { constants } from 'node:fs'
import { dirname, join } from 'node:path'
import { extractBundle } from './extract-zip'
import {
  command,
  directoryID,
  inspect,
  requireInstallerV2,
  type Destination
} from './install-capability'
import { manifestName, receiveArchive, verifyManifest, type MacManifest } from './release-artifact'

export type Staged = {
  root: string
  rootID: string
  candidate: string
  newID: string
  newHash: string
  destination: Destination
  manifest: MacManifest
}

export function compareDottedVersions(left: string, right: string): number {
  const parse = (value: string): number[] => {
    const trimmed = value.trim()
    if (!/^\d+(?:\.\d+)*$/.test(trimmed)) {
      throw new Error(`Invalid version: ${value}`)
    }
    return trimmed.split('.').map((part) => Number.parseInt(part, 10))
  }
  const a = parse(left)
  const b = parse(right)
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index++) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0)
    if (diff !== 0) {
      return diff
    }
  }
  return 0
}

export function isMachOHeader(bytes: Buffer): boolean {
  if (bytes.length < 8) {
    return false
  }
  const magic = bytes.readUInt32BE(0)
  if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(magic)) {
    return true
  }
  if (magic === 0xcafebabe || magic === 0xcafebabf) {
    const nfatArch = bytes.readUInt32BE(4)
    return nfatArch >= 1 && nfatArch <= 20
  }
  return false
}

export function resignEntitlementArgs(app: string, path: string, plists: string): string[] {
  const relative = path.slice(app.length).replaceAll('\\', '/')
  if (relative.endsWith('/Orca Computer Use.app')) {
    return ['--entitlements', join(plists, 'entitlements.computer-use.mac.plist')]
  }
  if (
    relative.endsWith('/Orca Agents.app') ||
    relative.includes('/Orca Agents.app/') ||
    relative.includes('/runtime/bun-aot/')
  ) {
    return ['--preserve-metadata=identifier,entitlements,flags']
  }
  if (
    path === app ||
    (path.endsWith('.app') &&
      !relative.endsWith('/Orca Menu Bar.app') &&
      !relative.includes('/Orca Menu Bar.app/'))
  ) {
    return ['--entitlements', join(plists, 'entitlements.mac.plist')]
  }
  return []
}

async function header(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const bytes = Buffer.alloc(12)
    const { bytesRead } = await file.read(bytes, 0, 12, 0)
    return bytes.subarray(0, bytesRead)
  } finally {
    await file.close()
  }
}

async function validate(app: string, data: MacManifest): Promise<void> {
  const plist = join(app, 'Contents/Info.plist')
  if (!(await lstat(plist)).isFile()) {
    throw new Error('Invalid Info.plist')
  }
  const info = JSON.parse(await command('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist]))
  if (
    info.NipcatUpdateRepository !== data.repo ||
    info.CFBundleIdentifier !== 'com.stablyai.orca' ||
    info.CFBundleShortVersionString !== data.version ||
    info.LSMinimumSystemVersion !== data.minSystemVersion ||
    info.CFBundleExecutable !== 'Orca'
  ) {
    throw new Error('Wrong application or version')
  }
  const main = join(app, 'Contents/MacOS/Orca')
  await access(main, constants.X_OK)
  const bytes = await header(main)
  if (
    bytes.length < 8 ||
    bytes.readUInt32LE(0) !== 0xfeedfacf ||
    bytes.readUInt32LE(4) !== 0x0100000c
  ) {
    throw new Error('Expected arm64 Mach-O executable')
  }
  const system = await command('/usr/bin/sw_vers', ['-productVersion'])
  if (compareDottedVersions(system, data.minSystemVersion) < 0) {
    throw new Error('Update requires a newer version of macOS')
  }
}

async function resign(app: string, destination: Destination, signal: AbortSignal): Promise<string> {
  const { helper, signature, keychain } = destination
  const plists = join(app, 'Contents/Resources/update-signing')
  const sign = async (path: string): Promise<void> => {
    signal.throwIfAborted()
    const args = [
      '--force',
      '--sign',
      signature.signer,
      '--keychain',
      keychain,
      '--timestamp=none',
      ...resignEntitlementArgs(app, path, plists)
    ]
    try {
      await command(helper, ['key', keychain, signature.fingerprint], 10000)
      await command('/usr/bin/codesign', [...args, path], 60000)
    } catch {
      throw new Error(
        'Could not sign this update. Unlock your login keychain and grant non-interactive codesign access (including apple-tool: via security set-key-partition-list), or download manually.'
      )
    }
  }
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdirWithFileTypes(dir)) {
      signal.throwIfAborted()
      const path = join(dir, entry.name)
      if (
        entry.isSymbolicLink() ||
        entry.name.endsWith('.asar') ||
        entry.name === '_CodeSignature'
      ) {
        continue
      }
      if (entry.isDirectory()) {
        if (
          ['orcad-template', 'ripgrep'].includes(entry.name) &&
          dir === join(app, 'Contents/Resources')
        ) {
          continue
        }
        await walk(path)
        if (/\.(app|framework|xpc|appex)$/.test(entry.name)) {
          await sign(path)
        }
      } else if (
        entry.isFile() &&
        !entry.name.startsWith('agent-browser-darwin-') &&
        isMachOHeader(await header(path))
      ) {
        await sign(path)
      }
    }
  }
  await walk(app)
  await sign(app)
  await command(
    '/usr/bin/codesign',
    ['--verify', '--deep', '--strict', '--all-architectures', app],
    120000
  )
  await command('/usr/bin/codesign', ['--verify', `-R=${signature.requirement}`, app])
  const signed = await inspect(helper, app, true)
  if (signed.native || signature.fingerprint !== signed.fingerprint) {
    throw new Error('Signing identity changed')
  }
  return signed.cdhash
}

export async function stageBundle(
  destination: Destination,
  current: string,
  version: string,
  download: (name: string) => Promise<AsyncIterable<Buffer>>,
  progress: (percent: number) => void,
  signal: AbortSignal,
  publicKey?: string
): Promise<Staged> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of await download(manifestName)) {
    length += chunk.length
    if (length > 16384) {
      throw new Error('Oversized update manifest')
    }
    chunks.push(chunk)
  }
  const manifest = verifyManifest(Buffer.concat(chunks), version, current, publicKey)
  const parent = dirname(destination.target)
  const fs = await statfs(parent)
  if (fs.bavail * fs.bsize < manifest.size * 3 + 256 * 1024 ** 2) {
    throw new Error('Insufficient free space for update')
  }
  const root = await mkdtemp(join(parent, '.nipcat-update-'))
  const rootID = await directoryID(root)
  try {
    const zip = join(root, 'release.zip')
    const file = await receiveArchive(zip, manifest, await download(manifest.assetName), progress)
    let candidate: string
    try {
      await unlink(zip)
      signal.throwIfAborted()
      candidate = await extractBundle(file, join(root, 'payload'), signal)
    } finally {
      await file.close()
    }
    await validate(candidate, manifest)
    const newHash = await resign(candidate, destination, signal)
    await requireInstallerV2(join(candidate, 'Contents/MacOS/orca-mac-update'))
    signal.throwIfAborted()
    return {
      root,
      rootID,
      candidate,
      newID: await directoryID(candidate),
      newHash,
      destination,
      manifest
    }
  } catch (error) {
    if ((await directoryID(root).catch(() => null)) === rootID) {
      await rm(root, { recursive: true, force: true })
    }
    throw error
  }
}
