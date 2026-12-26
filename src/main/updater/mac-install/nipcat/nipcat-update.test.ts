import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, mkdir, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, type Zippable, type ZippableFile } from 'fflate'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { macCoordinationRoot } from '../../../../shared/remote-runtime/serve-supervisor/serve-bundle-coordination'
import { extractBundle } from './extract-zip'
import { assertShipItIdle, recoveryRequired, acknowledgeStartup } from './install-handoff'
import { directoryID } from './install-capability'
import { receiveArchive, verifyManifest } from './release-artifact'
import { MacUpdateChannel } from './channel'

vi.mock('electron', () => ({ app: { isPackaged: true, getVersion: () => current } }))

const current = '1.0.0-nipcat.1'
const version = '1.0.0-nipcat.2'
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const pin = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const manifest = {
  repo: 'NipcatStudio/orca',
  tag: `v${version}`,
  version,
  arch: 'arm64',
  assetName: `Orca-${version}-arm64-mac.zip`,
  size: 3,
  sha512: createHash('sha512').update('zip').digest('base64'),
  minSystemVersion: '13.4',
  daemonProtocolVersion: 1000
}
const envelope = (changes: Record<string, unknown> = {}, tamper = false): Buffer => {
  const payload = Buffer.from(JSON.stringify({ ...manifest, ...changes }))
  const signature = sign(null, payload, privateKey)
  if (tamper) {
    signature[0] ^= 1
  }
  return Buffer.from(
    JSON.stringify({ payload: payload.toString('base64'), signature: signature.toString('base64') })
  )
}

let root: string
let dir: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'nipcat-test-')))
  dir = join(macCoordinationRoot(root), 'bundle-coordination')
  await mkdir(dir, { recursive: true })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

it('requires an Ed25519 signature over an exact newer Nipcat asset', () => {
  expect(verifyManifest(envelope(), version, current, pin).version).toBe('1.0.0-nipcat.2')
  expect(() => verifyManifest(envelope({}, true), version, current, pin)).toThrow(/signature/)
  expect(() => verifyManifest(envelope(), version, '1.0.0-nipcat.10', pin)).toThrow(/downgraded/)
  for (const change of [
    { arch: 'x64' },
    { repo: 'untrusted/orca' },
    { tag: 'v0' },
    { assetName: '../other.zip' },
    { daemonProtocolVersion: 0 },
    { size: -1 },
    { sha512: 'not base64' },
    { minSystemVersion: 'latest' }
  ]) {
    expect(() => verifyManifest(envelope(change), version, current, pin)).toThrow(
      /Incompatible|encoding/
    )
  }
})

it('checks size and SHA-512 before handing the same file to extraction', async () => {
  async function* stream(text: string) {
    yield Buffer.from(text)
  }
  const archive = await receiveArchive(join(root, 'good'), manifest, stream('zip'), () => {})
  try {
    const bytes = Buffer.alloc(3)
    await archive.read(bytes, 0, 3, 0)
    expect(bytes.toString()).toBe('zip')
  } finally {
    await archive.close()
  }
  await expect(
    receiveArchive(join(root, 'bad'), manifest, stream('zap'), () => {})
  ).rejects.toThrow(/SHA-512/)
  await expect(
    receiveArchive(join(root, 'large'), manifest, stream('zips'), () => {})
  ).rejects.toThrow(/size/)
})

const link = (name: string): ZippableFile => [Buffer.from(name), { os: 3, attrs: 0o120777 << 16 }]
async function unpack(files: Zippable): Promise<string> {
  const file = await open(join(root, 'app.zip'), 'wx+')
  try {
    await file.writeFile(zipSync(files))
    return await extractBundle(file, join(root, 'payload'))
  } finally {
    await file.close()
  }
}

it.skipIf(process.platform === 'win32')(
  'preserves chained relative framework links without writing through them',
  async () => {
    const files: Zippable = { 'Orca.app/Versions/Current': link('A') }
    for (let index = 0; index < 16; index++) {
      files[`Orca.app/Versions/A/file${index}`] = Buffer.from('executable')
      files[`Orca.app/file${index}`] = link(`Versions/Current/file${index}`)
    }
    const app = await unpack(files)
    expect(await readFile(join(app, 'file15'), 'utf8')).toBe('executable')
    expect(await realpath(join(app, 'file0'))).toBe(join(app, 'Versions/A/file0'))
  }
)

it.each<[string, Zippable]>([
  ['absolute', { '/Orca.app/path': Buffer.alloc(0) }],
  ['parent', { 'Orca.app/../path': Buffer.alloc(0) }],
  ['unicode alias', { 'Orca.app/É': Buffer.alloc(0), 'Orca.app/e\u0301': Buffer.alloc(0) }],
  ['relative escape', { 'Orca.app/link': link('../outside') }],
  ['absolute symlink', { 'Orca.app/link': link('/outside') }],
  [
    'hard link metadata',
    { 'Orca.app/node': [Buffer.alloc(0), { extra: { 13: Buffer.from('other') } }] }
  ],
  ['cycle', { 'Orca.app/first': link('second'), 'Orca.app/second': link('first') }],
  ['device', { 'Orca.app/node': [Buffer.alloc(0), { os: 3, attrs: 0o020777 << 16 }] }],
  ['bomb', { 'Orca.app/large': Buffer.alloc(2 * 1024 ** 2) }]
])('rejects unsafe ZIP: %s', async (_name, files) => {
  await expect(unpack(files)).rejects.toThrow(/Unsafe/)
})

it('blocks competing installs and ShipIt requests across profiles', async () => {
  const lock = join(dir, 'install.lock')
  await writeFile(lock, '{}')
  await expect(assertShipItIdle(root)).rejects.toThrow(/active/)
  await rm(lock)
  const shipIt = join(root, 'Library/Caches/com.stablyai.orca.ShipIt')
  await mkdir(shipIt, { recursive: true })
  await writeFile(join(shipIt, 'ShipItState.plist'), '')
  await expect(assertShipItIdle(root)).rejects.toThrow(/active/)
})

it('blocks unresolved swaps and repeated rollback attempts but permits a later fixed version', async () => {
  const journal = join(dir, 'nipcat-transaction.json')
  const target = join(root, 'Orca.app')
  for (const state of ['committed', 'swapped', 'launched', 'ambiguous', 'rolled_back']) {
    await writeFile(journal, JSON.stringify({ target, state, version }))
    expect(await recoveryRequired(target, version, root)).toBe(true)
  }
  expect(await recoveryRequired(target, '1.0.0-nipcat.3', root)).toBe(false)
})

it('acknowledges only the expected replacement, version and launch nonce', async () => {
  const target = join(root, 'Orca.app')
  const candidate = join(root, '.nipcat-update-nonce/payload/Orca.app')
  await mkdir(target)
  await mkdir(candidate, { recursive: true })
  await writeFile(
    join(dir, 'nipcat-transaction.json'),
    JSON.stringify({
      state: 'launched',
      pid: process.pid,
      target,
      candidate,
      profile: root,
      version,
      nonce: 'once',
      oldID: await directoryID(candidate),
      newID: await directoryID(target)
    })
  )
  const executable = join(target, 'Contents/MacOS/Orca')
  const ack = join(root, '.nipcat-update-nonce/health.json')
  await acknowledgeStartup(version, root, root, executable, ['--nipcat-update=other'])
  await expect(readFile(ack)).rejects.toMatchObject({ code: 'ENOENT' })
  await acknowledgeStartup(version, root, root, executable, ['--nipcat-update=once'])
  expect(JSON.parse(await readFile(ack, 'utf8'))).toEqual({
    nonce: 'once',
    version,
    bundlePath: target
  })
})

it('never advertises an unprobed or blocked signing identity as available', async () => {
  const channel = new MacUpdateChannel()
  expect(channel.reason('release', 'interactive', current, version)).toBe('mac-probing')
  await channel.refresh(false, current, version)
  expect(channel.reason('release', 'interactive', current, version)).toBe('mac-source')
  channel.capability = { kind: 'manual', reason: 'mac-keychain' }
  expect(channel.reason('release', 'interactive', current, version)).toBe('mac-keychain')
})

it.runIf(process.platform === 'darwin')(
  'refuses remote downloads before manual browser fallback on a locked keychain',
  async () => {
    const { UpdaterSetup } = await import('../../lifecycle/updater-setup')
    class LockedHost extends UpdaterSetup {
      constructor() {
        super()
        this.autoUpdaterInitialized = true
        this.currentStatus = { state: 'available', version, changelog: null }
        this.availableVersion = version
        this.macChannel.capability = { kind: 'manual', reason: 'mac-keychain' }
      }
    }
    const host = new LockedHost()
    expect(host.getRemoteServerUpdaterSnapshot('host').support).toEqual({
      installMode: 'interactive',
      automatic: false,
      reason: 'mac-keychain'
    })
    expect(() => host.downloadRemoteServerUpdate('host')).toThrow('remote_update_manual_required')
  }
)
