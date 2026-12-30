import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { createServer } from 'node:net'
import {
  mkdtemp,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, type Zippable, type ZippableFile } from 'fflate'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { macCoordinationRoot } from '#shared/remote-runtime/serve-supervisor/serve-bundle-coordination'
import {
  blocksDesktop,
  recoverMacLaunch,
  type MacTicket
} from '#shared/remote-runtime/serve-supervisor/mac-update-ticket'
import { admitDesktop, directoryIdentity, readMacTicket } from '../../../startup/mac-update-prelock'
import { probeTrialRuntime } from '../../../startup/mac-update-trial-rpc'
import { publishTrialHealth } from '../../../startup/mac-update-trial'
import {
  initializeDesktopCoreOwnerForStartup,
  resetDesktopCoreOwnerStoreForTests,
  setDesktopCoreOwnerEnabled
} from '../../../startup/desktop-core-owner-store'
import { createRuntimeTransportMetadata } from '../../../runtime/rpc/server/runtime-rpc-socket-metadata'
import { extractBundle } from './extract-zip'
import {
  assertShipItIdle,
  MacCommitUncertainError,
  recoveryRequired,
  withInstallerCopy
} from './install-handoff'
import { allowsMacDesktopTrial, command, probeMac, requireInstallerV2 } from './install-capability'
import * as updaterDiagnostics from '../../updater-lifecycle-diagnostics'
import {
  isValidEd25519PublicKey,
  receiveArchive,
  releaseKeyConfigured,
  verifyManifest
} from './release-artifact'
import releaseKey from './release-key.json'
import {
  compareDottedVersions,
  isMachOHeader,
  resignEntitlementArgs,
  type Staged
} from './stage-bundle'
import { MacUpdateChannel } from './channel'

const { openExternalMock, quitMock, appState } = vi.hoisted(() => ({
  openExternalMock: vi.fn(async () => undefined),
  quitMock: vi.fn(),
  appState: { isPackaged: true, version: '1.0.0-nipcat.1', userData: '' }
}))

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return appState.isPackaged
    },
    getVersion: () => appState.version,
    getPath: () => appState.userData || tmpdir(),
    quit: quitMock,
    once: vi.fn(),
    on: vi.fn()
  },
  shell: { openExternal: openExternalMock },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('../../lifecycle/electron-updater-proxy-session', () => ({
  prepareElectronUpdaterProxySession: () => ({}) as never,
  handleElectronUpdaterProxyLogin: () => {}
}))

it.runIf(process.platform === 'darwin')(
  'rejects legacy, future and ambiguous installer protocols before swap',
  async () => {
    const helper = join(root, 'installer')
    const probeDetail = 'incompatible-installer-protocol'
    for (const reply of ['exit 1', 'echo 1', 'echo 3', 'echo 2; echo 3']) {
      await writeFile(helper, `#!/bin/sh\n${reply}\n`, { mode: 0o700 })
      await expect(requireInstallerV2(helper)).rejects.toMatchObject({ probeDetail })
    }
    await writeFile(helper, '#!/bin/sh\n[ "$1" = protocol ] && echo 2\n')
    await expect(requireInstallerV2(helper)).resolves.toBeUndefined()
  }
)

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
  openExternalMock.mockClear()
  quitMock.mockClear()
  appState.isPackaged = true
  appState.version = current
  root = await realpath(await mkdtemp(join(tmpdir(), 'nipcat-test-')))
  appState.userData = root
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

it('validates the bundled Ed25519 release key and rejects missing, corrupt, and non-Ed25519 keys', () => {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({
    type: 'spki',
    format: 'pem'
  })
  expect(isValidEd25519PublicKey(releaseKey.publicKey)).toBe(true)
  expect(releaseKeyConfigured).toBe(true)
  expect(() => verifyManifest(envelope(), version, current)).toThrow(/signature/)
  expect(isValidEd25519PublicKey(pin)).toBe(true)
  expect(isValidEd25519PublicKey('')).toBe(false)
  expect(isValidEd25519PublicKey('not-a-pem')).toBe(false)
  expect(isValidEd25519PublicKey(rsa.toString())).toBe(false)
})

it('compares dotted macOS versions numerically with zero-padded components', () => {
  expect(compareDottedVersions('13.4', '13.4.0')).toBe(0)
  expect(compareDottedVersions('13.4.0', '13.4')).toBe(0)
  expect(compareDottedVersions('13.3.9', '13.4.0')).toBeLessThan(0)
  expect(compareDottedVersions('15.10', '15.2')).toBeGreaterThan(0)
  expect(() => compareDottedVersions('13.x', '13.4')).toThrow(/Invalid version/)
})

it('matches entitlements for Orca Agents.app itself without mis-signing Computer Use sub-binaries', () => {
  const app = '/fake/Orca.app'
  const plists = '/fake/Orca.app/Contents/Resources/update-signing'
  expect(resignEntitlementArgs(app, app, plists)).toEqual([
    '--entitlements',
    join(plists, 'entitlements.mac.plist')
  ])
  expect(
    resignEntitlementArgs(app, join(app, 'Contents/Resources/Orca Agents.app'), plists)
  ).toEqual(['--preserve-metadata=identifier,entitlements,flags'])
  expect(
    resignEntitlementArgs(
      app,
      join(app, 'Contents/Resources/Orca Agents.app/Contents/MacOS/orca-terminal-host'),
      plists
    )
  ).toEqual(['--preserve-metadata=identifier,entitlements,flags'])
  expect(
    resignEntitlementArgs(app, join(app, 'Contents/Resources/Orca Computer Use.app'), plists)
  ).toEqual(['--entitlements', join(plists, 'entitlements.computer-use.mac.plist')])
  expect(
    resignEntitlementArgs(
      app,
      join(app, 'Contents/Resources/Orca Computer Use.app/Contents/MacOS/helper'),
      plists
    )
  ).toEqual([])
  expect(
    resignEntitlementArgs(app, join(app, 'Contents/Resources/Orca Menu Bar.app'), plists)
  ).toEqual([])
  expect(
    resignEntitlementArgs(app, join(app, 'Contents/Frameworks/Orca Helper.app'), plists)
  ).toEqual(['--entitlements', join(plists, 'entitlements.mac.plist')])
})

it('distinguishes Mach-O fat binaries from Java class files sharing 0xcafebabe', () => {
  const fatTwoArch = Buffer.alloc(8)
  fatTwoArch.writeUInt32BE(0xcafebabe, 0)
  fatTwoArch.writeUInt32BE(2, 4)
  const javaClass = Buffer.alloc(8)
  javaClass.writeUInt32BE(0xcafebabe, 0)
  javaClass.writeUInt32BE(0x00000034, 4) // JDK 8 major=52
  const fatZero = Buffer.alloc(8)
  fatZero.writeUInt32BE(0xcafebabe, 0)
  fatZero.writeUInt32BE(0, 4)
  const machO64 = Buffer.alloc(8)
  machO64.writeUInt32BE(0xcffaedfe, 0)
  expect(isMachOHeader(fatTwoArch)).toBe(true)
  expect(isMachOHeader(machO64)).toBe(true)
  expect(isMachOHeader(javaClass)).toBe(false)
  expect(isMachOHeader(fatZero)).toBe(false)
  expect(isMachOHeader(Buffer.alloc(4))).toBe(false)
})

it('checks size and SHA-512 before handing the same file to extraction and unlinks bad downloads', async () => {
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
  const badPath = join(root, 'bad')
  await expect(receiveArchive(badPath, manifest, stream('zap'), () => {})).rejects.toThrow(
    /SHA-512/
  )
  await expect(readFile(badPath)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(
    receiveArchive(join(root, 'large'), manifest, stream('zips'), () => {})
  ).rejects.toThrow(/size/)
})

const link = (name: string): ZippableFile => [Buffer.from(name), { os: 3, attrs: 0o120777 << 16 }]
async function unpack(files: Zippable, targetRoot = join(root, 'payload')): Promise<string> {
  const file = await open(join(root, `app-${Math.random().toString(16).slice(2)}.zip`), 'wx+')
  try {
    await file.writeFile(zipSync(files))
    return await extractBundle(file, targetRoot)
  } finally {
    await file.close()
  }
}

it.skipIf(process.platform === 'win32')(
  'preserves chained relative framework links even when extraction root traverses a symlink',
  async () => {
    const realParent = join(root, 'real-parent')
    const linkParent = join(root, 'link-parent')
    await mkdir(realParent)
    await symlink(realParent, linkParent)
    const files: Zippable = { 'Orca.app/Versions/Current': link('A') }
    for (let index = 0; index < 16; index++) {
      files[`Orca.app/Versions/A/file${index}`] = Buffer.from('executable')
      files[`Orca.app/file${index}`] = link(`Versions/Current/file${index}`)
    }
    const app = await unpack(files, join(linkParent, 'payload'))
    expect(await readFile(join(app, 'file15'), 'utf8')).toBe('executable')
    expect(await realpath(join(app, 'file0'))).toBe(join(await realpath(app), 'Versions/A/file0'))
  }
)

it.each<[string, Zippable]>([
  ['absolute', { '/Orca.app/path': Buffer.alloc(0) }],
  ['parent', { 'Orca.app/../path': Buffer.alloc(0) }],
  ['uppercase .ASAR parent', { 'Orca.app/Contents/Resources/APP.ASAR/evil.js': Buffer.alloc(0) }],
  ['mixed-case .AsAr parent', { 'Orca.app/Contents/Resources/app.AsAr/evil.js': Buffer.alloc(0) }],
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

it('refuses a live or unobservable ShipIt', async () => {
  await expect(assertShipItIdle(async () => null)).rejects.toThrow(/active/)
  await expect(
    assertShipItIdle(
      async () =>
        '/Orca.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt com.stablyai.orca.ShipIt'
    )
  ).rejects.toThrow(/active/)
  await expect(assertShipItIdle(async () => '')).resolves.toBeUndefined()
})

it.runIf(process.platform === 'darwin')(
  'records sanitized probe failure diagnostics without leaking paths and tolerates diagnostics errors',
  async () => {
    const spy = vi.spyOn(updaterDiagnostics, 'recordUpdaterLifecycle')
    try {
      const result = await probeMac(true, current, {
        executable: join(root, 'Missing.app/Contents/MacOS/Orca')
      })
      expect(result).toEqual({ kind: 'manual', reason: 'mac-unsafe-path' })
      expect(spy).toHaveBeenCalledWith(
        'macos_local_resign_probe_failed',
        expect.objectContaining({
          reason: 'mac-unsafe-path',
          detail: expect.stringMatching(/^errno:ENOENT$/)
        }),
        expect.objectContaining({ level: 'warn' })
      )
      const recordedDetail = String(spy.mock.calls.at(-1)?.[1]?.detail ?? '')
      expect(recordedDetail).not.toContain(root)

      // Diagnostics failure must never break probeMac fallback contract.
      spy.mockImplementationOnce(() => {
        throw new Error('diagnostics disk full')
      })
      await expect(
        probeMac(true, current, {
          executable: join(root, 'Missing.app/Contents/MacOS/Orca')
        })
      ).resolves.toEqual({ kind: 'manual', reason: 'mac-unsafe-path' })

      // Non-whitelisted stderr tokens are never echoed verbatim; only whitelisted helper codes pass through.
      await expect(
        command('/bin/sh', ['-c', 'echo unknown-secret-token >&2; exit 7'])
      ).rejects.toMatchObject({ probeDetail: 'sh:exit-7' })
      await expect(
        command('/bin/sh', ['-c', 'echo keychain-locked >&2; exit 1'])
      ).rejects.toMatchObject({ probeDetail: 'sh:keychain-locked' })
    } finally {
      spy.mockRestore()
    }
  }
)

it.runIf(process.platform === 'darwin')(
  'only admits the original trial claim for the swapped bundle, profile and process',
  async () => {
    const target = join(root, 'Orca.app')
    const profile = join(root, 'profile')
    await mkdir(target)
    await mkdir(profile)
    const parentID = directoryIdentity(root)
    const path = join(dir, `nipcat-v2-${parentID}-Orca.app.json`)
    const plan: MacTicket['plan'] = {
      schema: 2,
      txid: randomUUID(),
      nonce: randomUUID(),
      version,
      target,
      profile,
      parentID,
      oldID: '1:1',
      newID: directoryIdentity(target),
      candidate: join(root, '.nipcat-update-test/payload/Orca.app'),
      rootID: '1:2'
    }
    const ticket: MacTicket = {
      plan,
      state: 'trial',
      writerPID: process.pid,
      writerStart: 1,
      cleanupPending: false,
      instance: { pid: process.pid, start: 1, executable: process.execPath }
    }
    const claim = `--nipcat-update=${plan.txid}:${plan.nonce}`
    await writeFile(path, JSON.stringify(ticket), { mode: 0o600 })
    const loaded = readMacTicket(target, root)
    expect(blocksDesktop(loaded)).toBe(true)
    expect(admitDesktop(loaded, profile, version, [claim])).toEqual(ticket)
    for (const args of [[], [claim, claim], [`${claim}x`]]) {
      expect(() => admitDesktop(loaded, profile, version, args)).toThrow()
    }
    expect(() => admitDesktop(loaded, root, version, [claim])).toThrow()
    expect(() => admitDesktop(loaded, profile, current, [claim])).toThrow()
    expect(() =>
      admitDesktop(
        { ...ticket, instance: { pid: process.pid + 1, start: 1, executable: process.execPath } },
        profile,
        version,
        [claim]
      )
    ).toThrow()
    expect(() =>
      admitDesktop({ ...ticket, plan: { ...plan, newID: parentID } }, profile, version, [claim])
    ).toThrow()
    expect(() => admitDesktop({ ...ticket, state: 'done' }, profile, version, [claim])).toThrow()
    expect(blocksDesktop({ ...ticket, state: 'done', cleanupPending: true })).toBe(false)
    await writeFile(path, JSON.stringify({ ...ticket, state: 'done', cleanupPending: true }))
    expect(await recoveryRequired(target, version, root)).toBe(true)
    await writeFile(path, JSON.stringify({ ...ticket, plan: { ...plan, parentID: 'other' } }))
    expect(() => readMacTicket(target, root)).toThrow()
    const alias = join(root, 'alias')
    await symlink(root, alias)
    const linked = join(alias, 'Orca.app')
    await writeFile(path, JSON.stringify(ticket))
    expect(readMacTicket(linked, root)).toEqual(ticket)
    const bin = join(target, 'Contents/MacOS')
    await mkdir(bin, { recursive: true })
    const helper = join(bin, 'orca-mac-update')
    await writeFile(helper, '#!/bin/sh\nexit 75\n', { mode: 0o700 })
    expect(await recoverMacLaunch(linked, 'cli', root)).toBe('busy')
    expect(await recoverMacLaunch(linked, 'desktop', root)).toBe('busy')
    const backup = join(root, 'backup')
    await mkdir(backup)
    const swapped = { ...ticket, plan: { ...plan, oldID: directoryIdentity(backup) } }
    await writeFile(path, JSON.stringify(swapped))
    await writeFile(
      helper,
      `#!/bin/sh
set -e
test "$1" = recover && test "$3" = '${plan.txid}' || exit 1
mv "$2" "$HOME/failed"
mv "$HOME/backup" "$2"
sed -i '' 's/"state":"trial"/"state":"rolled_back"/' "$HOME/Library/Application Support/orca/bundle-coordination/nipcat-v2-${parentID}-Orca.app.json"
`
    )
    expect(await recoverMacLaunch(linked, 'desktop', root)).toBe('relaunch')
    expect(await recoverMacLaunch(linked, 'cli', root)).toBe('allow')
    await writeFile(path, '{')
    expect(await recoverMacLaunch(linked, 'desktop', root)).toBe('allow')
    expect(await recoverMacLaunch(linked, 'cli', root)).toBe('allow')
    expect(() => readMacTicket(linked, root)).toThrow()
    expect(readMacTicket(join(root, 'missing.app'), root)).toBeNull()
  }
)

it.runIf(process.platform === 'darwin')(
  'requires a successful RPC reply bound to this runtime and request',
  async (context) => {
    const runtimeId = randomUUID()
    const transport = createRuntimeTransportMetadata(root, process.pid, 'darwin', runtimeId)
    if (!transport.endpoint.startsWith(`${root}/`)) {
      context.skip('Long temporary path would put the test socket outside its isolated directory')
    }
    await writeFile(
      join(root, 'orca-runtime.json'),
      JSON.stringify({
        pid: process.pid,
        runtimeId,
        authToken: 'fixture',
        transports: [transport]
      }),
      { mode: 0o600 }
    )
    const replies = [{ ok: false }, { id: 'stale' }, { _meta: { runtimeId: 'stale' } }, {}]
    const server = createServer((socket) =>
      socket.once('data', (data) => {
        const request = JSON.parse(data.toString())
        socket.end(
          `${JSON.stringify({
            id: request.id,
            ok:
              request.authToken === 'fixture' &&
              request.method === 'status.get' &&
              request.params.probe === true,
            result: { runtimeId },
            _meta: { runtimeId },
            ...replies.shift()
          })}\n`
        )
      })
    )
    await new Promise<void>((resolve, reject) =>
      server.once('error', reject).listen(transport.endpoint, resolve)
    )
    try {
      for (let index = 0; index < 3; index++) {
        await expect(probeTrialRuntime(root, runtimeId)).rejects.toThrow(/unavailable/)
      }
      await expect(probeTrialRuntime(root, runtimeId)).resolves.toBeUndefined()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
)

it('blocks unresolved swaps and repeated rollback attempts, permits failed_before_swap and newer fixed versions', async () => {
  const journal = join(dir, 'nipcat-transaction.json')
  const target = join(root, 'Orca.app')
  for (const state of ['committed', 'swapped', 'launched', 'ambiguous', 'rolled_back']) {
    await writeFile(journal, JSON.stringify({ target, state, version }))
    expect(await recoveryRequired(target, version, root)).toBe(true)
  }
  expect(await recoveryRequired(target, '1.0.0-nipcat.3', root)).toBe(false)
  await writeFile(journal, JSON.stringify({ target, state: 'failed_before_swap', version }))
  expect(await recoveryRequired(target, version, root)).toBe(false)
})

const destinationStub = () => ({
  target: join(root, 'Orca.app'),
  parentID: '1:1',
  oldID: '1:2',
  helper: join(root, 'helper'),
  keychain: join(root, 'kc'),
  signature: {
    fingerprint: 'a'.repeat(64),
    signer: 'b'.repeat(40),
    requirement: 'identifier "com.stablyai.orca"',
    cdhash: 'c'.repeat(40),
    native: false
  }
})

it('disallows a trial while a backend owner switch is pending', () => {
  try {
    initializeDesktopCoreOwnerForStartup({
      userDataPath: root,
      appVersion: current,
      isServeMode: false,
      env: {}
    })
    expect(allowsMacDesktopTrial()).toBe(true)
    expect(setDesktopCoreOwnerEnabled(true)).toMatchObject({
      appliedOwner: 'main',
      configuredEnabled: true
    })
    expect(allowsMacDesktopTrial()).toBe(false)
  } finally {
    resetDesktopCoreOwnerStoreForTests()
  }
})

it.runIf(process.platform === 'darwin')(
  'removes an uncommitted installer on rejection, retaining only the committed retry',
  async () => {
    const destination = destinationStub()
    await writeFile(destination.helper, 'helper')
    const stage = join(root, 'stage')
    await mkdir(stage)
    const staged = { root: stage, rootID: directoryIdentity(stage), destination }
    await expect(
      withInstallerCopy(staged, randomUUID(), async () => {
        throw new Error('declined')
      })
    ).rejects.toThrow(/declined/)
    expect(await readdir(stage)).toEqual([])
    const txid = randomUUID()
    await withInstallerCopy(staged, txid, async (_path, commit) => {
      commit()
    })
    expect(await readdir(stage)).toEqual([`installer-${txid}`])
  }
)

it.runIf(process.platform === 'darwin')(
  'refuses a linked transaction marker and cleans up a failed health publish',
  async () => {
    const txid = randomUUID()
    const marker = join(root, 'transaction-id')
    const proof = join(root, 'health.json')
    await writeFile(join(root, 'other'), txid, { mode: 0o600 })
    await symlink(join(root, 'other'), marker)
    const publish = () => publishTrialHealth(root, txid, 'proof', async () => {})
    await expect(publish()).rejects.toThrow()
    await rm(marker)
    await writeFile(marker, txid, { mode: 0o600 })
    await mkdir(proof)
    await expect(publish()).rejects.toThrow()
    expect((await readdir(root)).filter((name) => name.startsWith('health-'))).toEqual([])
    await rm(proof, { recursive: true })
    await publish()
    expect(await readFile(proof, 'utf8')).toBe('proof')
  }
)

it('never advertises an unprobed, pinned, or blocked signing identity as available', async () => {
  const channel = new MacUpdateChannel()
  expect(channel.reason('release', 'interactive', current, version)).toBe('mac-probing')
  await channel.refresh(false, current, version)
  expect(channel.reason('release', 'interactive', current, version)).toBe('mac-source')
  channel.capability = { kind: 'manual', reason: 'mac-keychain' }
  expect(channel.reason('release', 'interactive', current, version)).toBe('mac-keychain')
  channel.capability = {
    kind: 'local-resign',
    reason: 'available',
    destination: destinationStub()
  }
  expect(channel.reason('release', 'interactive', current, version, false)).toBe('available')
  expect(channel.reason('release', 'interactive', current, version, true)).toBe('mac-source')
  expect(channel.reason('local', 'interactive', current, version, false)).toBe('mac-source')
})

it.runIf(process.platform === 'darwin')(
  'refuses remote downloads before manual browser fallback on a locked keychain',
  async () => {
    const { createUpdaterCollaborators } = await import('../../updater-collaborators')
    const { RemoteServerUpdates } = await import('../../lifecycle/remote-server-updates')
    const updater = createUpdaterCollaborators()
    updater.available.offer(version)
    updater.status.send({ state: 'available', version, changelog: null })
    updater.macChannel.capability = { kind: 'manual', reason: 'mac-keychain' }
    const remote = new RemoteServerUpdates({ ...updater, isUpdaterReady: () => true })
    expect(remote.snapshot('host').support).toEqual({
      installMode: 'interactive',
      automatic: false,
      reason: 'mac-keychain'
    })
    expect(() => remote.download('host')).toThrow('remote_update_manual_required')
    updater.macChannel.capability = { kind: 'native', reason: 'available' }
    expect(remote.snapshot('host').pinnedVersionSupported).toBe(true)
    updater.macChannel.capability = {
      kind: 'local-resign',
      reason: 'available',
      destination: destinationStub()
    }
    expect(remote.snapshot('host')).not.toHaveProperty('pinnedVersionSupported')
    expect(remote.snapshot('host').support.automatic).toBe(true)
    const rejected = remote.check('host', { targetTag: `v${version}` })
    expect(rejected.support).toMatchObject({
      automatic: false,
      reason: 'pinned-update-unsupported'
    })
    expect(rejected).not.toHaveProperty('pinnedVersion')
    expect(updater.feed.isPinnedBuild).toBe(false)
    expect(updater.status.current.state).toBe('available')
    updater.settings.connect({ installMode: 'supervised-headless-serve' })
    expect(remote.snapshot('host').support.automatic).toBe(false)
    expect(remote.snapshot('host')).not.toHaveProperty('pinnedVersionSupported')
  }
)

it.runIf(process.platform === 'darwin')(
  'handles macOS local and pinned build regressions without opening .dmg on non-native builds',
  async () => {
    const { createUpdaterCollaborators } = await import('../../updater-collaborators')
    const makeHost = (kind: 'native' | 'local-resign' | 'manual') => {
      const updater = createUpdaterCollaborators()
      const autoDownloadMock = vi.fn(async () => [])
      updater.feed.autoUpdater = () =>
        ({
          autoInstallOnAppQuit: false,
          allowDowngrade: false,
          disableDifferentialDownload: false,
          allowPrerelease: false,
          downloadUpdate: autoDownloadMock
        }) as never
      updater.available.offer(version)
      updater.status.send({ state: 'available', version, changelog: null })
      updater.macChannel.capability =
        kind === 'native'
          ? { kind: 'native', reason: 'available' }
          : kind === 'local-resign'
            ? {
                kind: 'local-resign',
                reason: 'available',
                destination: destinationStub()
              }
            : { kind: 'manual', reason: 'mac-signature' }
      vi.spyOn(updater.downloads, 'refreshMacCapability').mockResolvedValue(undefined)
      return { updater, autoDownloadMock }
    }

    // Native + local build keeps existing exemption and proceeds to autoUpdater.downloadUpdate.
    const nativeLocal = makeHost('native')
    Object.defineProperty(nativeLocal.updater.feed, 'source', { get: () => 'local' })
    nativeLocal.updater.downloads.download()
    await vi.waitFor(() => {
      expect(nativeLocal.autoDownloadMock).toHaveBeenCalledTimes(1)
    })
    expect(openExternalMock).not.toHaveBeenCalled()

    // local-resign + local build errors cleanly and never opens browser .dmg.
    const resignLocal = makeHost('local-resign')
    Object.defineProperty(resignLocal.updater.feed, 'source', { get: () => 'local' })
    resignLocal.updater.downloads.download()
    await vi.waitFor(() => {
      expect(resignLocal.updater.status.current.state).toBe('error')
    })
    expect(resignLocal.autoDownloadMock).not.toHaveBeenCalled()
    expect(openExternalMock).not.toHaveBeenCalled()

    // manual + pinned build errors cleanly and never triggers shell.openExternal(.dmg).
    const manualPinned = makeHost('manual')
    Object.defineProperty(manualPinned.updater.feed, 'isPinnedBuild', { get: () => true })
    manualPinned.updater.downloads.download()
    await vi.waitFor(() => {
      expect(manualPinned.updater.status.current.state).toBe('error')
    })
    expect(manualPinned.autoDownloadMock).not.toHaveBeenCalled()
    expect(openExternalMock).not.toHaveBeenCalled()

    // local-resign + pinned build also refuses cleanly without opening browser .dmg.
    const resignPinned = makeHost('local-resign')
    Object.defineProperty(resignPinned.updater.feed, 'isPinnedBuild', { get: () => true })
    resignPinned.updater.downloads.download()
    await vi.waitFor(() => {
      expect(resignPinned.updater.status.current.state).toBe('error')
    })
    expect(openExternalMock).not.toHaveBeenCalled()
  }
)

it.runIf(process.platform === 'darwin')(
  'drives local-resign 99% -> downloaded -> install/abort lifecycle and guards uncertain COMMIT without retryAction: install',
  async () => {
    const { createUpdaterCollaborators } = await import('../../updater-collaborators')
    const stagedStub: Staged = {
      rootID: '1:4',
      root: join(root, '.nipcat-update-stub'),
      candidate: join(root, '.nipcat-update-stub/payload/Orca.app'),
      newID: '1:3',
      newHash: 'd'.repeat(40),
      manifest,
      destination: destinationStub()
    }
    const updater = createUpdaterCollaborators()
    const emitted: unknown[] = []
    let refreshCount = 0
    updater.feed.autoUpdater = () => ({ autoInstallOnAppQuit: true }) as never
    updater.available.offer(version)
    updater.status.send({ state: 'available', version, changelog: null })
    updater.macChannel.capability = {
      kind: 'local-resign',
      reason: 'available',
      destination: stagedStub.destination
    }
    vi.spyOn(updater.downloads, 'refreshMacCapability').mockImplementation(async () => {
      refreshCount++
    })
    const origSend = updater.status.send.bind(updater.status)
    vi.spyOn(updater.status, 'send').mockImplementation((status, opts) => {
      emitted.push(status)
      origSend(status, opts)
    })
    const channel = updater.macChannel
    vi.spyOn(channel, 'download').mockImplementation(async (_cur, _ver, progress) => {
      progress(50)
      progress(99)
      ;(channel as unknown as { staged: Staged | null }).staged = stagedStub
      return true
    })

    updater.downloads.download()
    await vi.waitFor(() => {
      expect(updater.status.current).toMatchObject({ state: 'downloaded', version })
    })
    expect(emitted).toContainEqual({ state: 'downloading', version, percent: 99 })
    expect(channel.ready).toBe(true)

    // Pre-COMMIT failure keeps retryAction: 'install' with accurate non-session-prep copy.
    vi.spyOn(channel, 'install').mockRejectedValueOnce(
      new Error('Application or signing key changed.')
    )
    await updater.installs.install('manual')
    const preCommitError = updater.status.current
    expect(preCommitError).toMatchObject({
      state: 'error',
      version,
      retryAction: 'install'
    })
    if (preCommitError.state === 'error') {
      expect(preCommitError.message).toContain('Could not start the macOS update.')
      expect(preCommitError.message).not.toContain('Could not prepare the session for restart.')
    }

    // Post-COMMIT uncertain failure sets handedOff=true, never offers retryAction: 'install', and refreshes capability.
    vi.spyOn(channel, 'install').mockImplementationOnce(async () => {
      ;(channel as unknown as { handedOff: boolean }).handedOff = true
      throw new MacCommitUncertainError()
    })
    const refreshesBefore = refreshCount
    await updater.installs.install('manual')
    const uncertainError = updater.status.current
    expect(uncertainError).toMatchObject({
      state: 'error',
      version,
      retryable: false
    })
    expect('retryAction' in uncertainError ? uncertainError.retryAction : undefined).toBeUndefined()
    expect(refreshCount).toBeGreaterThan(refreshesBefore)
    expect(channel.reason('release', 'interactive', current, version)).toBe('mac-recovery')
  }
)

it.runIf(process.platform === 'darwin')(
  'refreshes mac capability on required team update offers so rolled_back versions do not re-download',
  async () => {
    const { createUpdaterCollaborators } = await import('../../updater-collaborators')
    const updater = createUpdaterCollaborators()
    updater.feed.autoUpdater = () => ({ allowPrerelease: false, setFeedURL: vi.fn() }) as never
    let refreshCalls = 0
    const channelDownload = vi.fn(async () => false)
    updater.settings.connect({
      getTeamUpdatePolicy: () => ({ orgIds: ['org'], minimumVersion: version })
    })
    updater.teamRules.pinApprovedFeed(
      'https://github.com/NipcatStudio/orca/releases/latest/download',
      { orgIds: ['org'], minimumVersion: version },
      [`v${version}`]
    )
    updater.available.offer(version)
    updater.macChannel.capability = {
      kind: 'local-resign',
      reason: 'available',
      destination: destinationStub()
    }
    vi.spyOn(updater.macChannel, 'download').mockImplementation(channelDownload)
    vi.spyOn(updater.downloads, 'refreshMacCapability').mockImplementation(async () => {
      refreshCalls++
      updater.macChannel.capability = { kind: 'manual', reason: 'mac-recovery' }
    })

    updater.downloads.publishOffer(
      { state: 'available', version, changelog: null },
      { eligible: true, backgroundCheck: true }
    )
    await vi.waitFor(() => {
      expect(refreshCalls).toBe(1)
    })
    expect(channelDownload).not.toHaveBeenCalled()
    expect(openExternalMock).not.toHaveBeenCalled()
  }
)

it('awaits async refreshMacCapability in updater-service remote snapshot calls', async () => {
  const updaterService = await import('../../updater-service')
  const snapshot = await updaterService.getRemoteServerUpdaterSnapshot('test-runtime')
  expect(snapshot.runtimeId).toBe('test-runtime')
  expect(snapshot.support).toBeDefined()
  if (process.platform === 'darwin') {
    // After awaiting refreshMacCapability, reason is no longer the unprobed 'mac-probing' state.
    expect(snapshot.support.reason).not.toBe('mac-probing')
  }
})
