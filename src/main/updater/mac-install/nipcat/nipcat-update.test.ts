import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  mkdtemp,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, type Zippable, type ZippableFile } from 'fflate'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { macCoordinationRoot } from '../../../../shared/remote-runtime/serve-supervisor/serve-bundle-coordination'
import type { UpdateStatus } from '../../../../shared/updater/update-status-types'
import { extractBundle } from './extract-zip'
import {
  acknowledgeStartup,
  assertShipItIdle,
  MacCommitUncertainError,
  recoveryRequired
} from './install-handoff'
import { command, directoryID, probeMac } from './install-capability'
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

it('reclaims stale ShipItState.plist and dead staging owners while blocking live ShipIt, live owners, and symlinks', async () => {
  const lock = join(dir, 'install.lock')
  await writeFile(lock, JSON.stringify({ pid: process.pid }))
  await expect(assertShipItIdle(root)).rejects.toThrow(/active/)

  // Dead PID or corrupted lock left by a pre-commit crash is reclaimed automatically.
  await writeFile(lock, JSON.stringify({ pid: 99999999 }))
  await expect(assertShipItIdle(root)).resolves.toContain('ShipItState.plist')
  await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' })

  await writeFile(lock, '{')
  await expect(assertShipItIdle(root)).resolves.toContain('ShipItState.plist')

  if (process.platform === 'darwin') {
    // Reused PID with stale startedAt is reclaimed too.
    await writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: 1 }))
    await expect(assertShipItIdle(root)).resolves.toContain('ShipItState.plist')
  }

  const shipItDir = join(root, 'Library/Caches/com.stablyai.orca.ShipIt')
  const shipItPlist = join(shipItDir, 'ShipItState.plist')
  const ownersDir = join(dir, 'shipit-staging-owners')
  await mkdir(shipItDir, { recursive: true })
  await mkdir(ownersDir, { recursive: true })

  // Stale ShipItState.plist + dead staging owner with no running ShipIt is safely cleaned up.
  await writeFile(shipItPlist, 'stale-plist')
  await writeFile(join(ownersDir, '99999999'), '')
  await expect(
    assertShipItIdle(root, { isProcessAlive: () => false, listProcesses: async () => '' })
  ).resolves.toBe(shipItPlist)
  await expect(readFile(shipItPlist)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(join(ownersDir, '99999999'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' })

  // Live staging owner blocks cleanup and preserves ShipItState.plist.
  await writeFile(shipItPlist, 'live-owner-plist')
  await writeFile(join(ownersDir, String(process.pid)), '')
  await expect(
    assertShipItIdle(root, {
      isProcessAlive: (pid) => pid === process.pid,
      listProcesses: async () => ''
    })
  ).rejects.toThrow(/active/)
  expect(await readFile(shipItPlist, 'utf8')).toBe('live-owner-plist')
  await rm(join(ownersDir, String(process.pid)))

  // Running com.stablyai.orca ShipIt blocks cleanup and preserves ShipItState.plist.
  await expect(
    assertShipItIdle(root, {
      isProcessAlive: () => false,
      listProcesses: async () =>
        `${join(root, 'Orca.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt')} com.stablyai.orca.ShipIt ${shipItPlist}`
    })
  ).rejects.toThrow(/ShipIt may be active/)
  expect(await readFile(shipItPlist, 'utf8')).toBe('live-owner-plist')
  await rm(shipItPlist)

  // Symlink ShipItState.plist or ShipIt cache dir is refused without touching its target.
  if (process.platform !== 'win32') {
    const victim = join(root, 'victim-file')
    await writeFile(victim, 'keep-me')
    await symlink(victim, shipItPlist)
    await expect(
      assertShipItIdle(root, { isProcessAlive: () => false, listProcesses: async () => '' })
    ).rejects.toThrow(/active/)
    expect(await readFile(victim, 'utf8')).toBe('keep-me')
    await rm(shipItPlist)

    const victimDir = join(root, 'victim-dir')
    await mkdir(victimDir, { recursive: true })
    await writeFile(join(victimDir, 'ShipItState.plist'), 'keep-dir-target')
    await rm(shipItDir, { recursive: true, force: true })
    await symlink(victimDir, shipItDir)
    await expect(
      assertShipItIdle(root, { isProcessAlive: () => false, listProcesses: async () => '' })
    ).rejects.toThrow(/active/)
    expect(await readFile(join(victimDir, 'ShipItState.plist'), 'utf8')).toBe('keep-dir-target')
    await rm(shipItDir)

    // Symlink install.lock is refused via O_NOFOLLOW without reading or deleting its target.
    const lockVictim = join(root, 'lock-victim')
    await writeFile(lockVictim, JSON.stringify({ pid: 99999999 }))
    await symlink(lockVictim, lock)
    await expect(
      assertShipItIdle(root, { isProcessAlive: () => false, listProcesses: async () => '' })
    ).rejects.toThrow(/active/)
    expect(await readFile(lockVictim, 'utf8')).toContain('99999999')
    await rm(lock)

    // Concurrent ticket+link acquisition serializes cleanly and leaves no ticket or lock behind.
    await mkdir(shipItDir, { recursive: true })
    await writeFile(shipItPlist, 'stale-race')
    let releaseFirstCheck: () => void = () => {}
    const waitFirstCheck = new Promise<void>((resolve) => {
      releaseFirstCheck = resolve
    })
    let calls = 0
    const first = assertShipItIdle(root, {
      isProcessAlive: (pid) => pid === process.pid,
      listProcesses: async () => {
        calls++
        if (calls === 2) {
          await waitFirstCheck
        }
        return ''
      }
    })
    await new Promise((r) => setTimeout(r, 30))
    const second = assertShipItIdle(root, {
      isProcessAlive: (pid) => pid === process.pid,
      listProcesses: async () => ''
    })
    await expect(second).rejects.toThrow(/active/)
    releaseFirstCheck()
    await expect(first).resolves.toBe(shipItPlist)
    const dirEntries = await readdir(dir)
    expect(dirEntries.some((name) => name.startsWith('.install-ticket-'))).toBe(false)
    expect(dirEntries).not.toContain('install.lock')

    // Symlink bundle-coordination directory is refused at entry.
    const fakeCoord = join(root, 'fake-coord')
    await mkdir(fakeCoord, { recursive: true })
    await rm(dir, { recursive: true, force: true })
    await symlink(fakeCoord, dir)
    await expect(
      assertShipItIdle(root, { isProcessAlive: () => false, listProcesses: async () => '' })
    ).rejects.toThrow(/active/)
    await rm(dir)
  }
})

it.runIf(process.platform === 'darwin')(
  'validates hex-encoded and raw XML ACLAuthorizationPartitionID labels strictly in orca-mac-update',
  async () => {
    const bin = join(root, 'orca-mac-update-test')
    execFileSync(
      '/usr/bin/swiftc',
      [
        '-D',
        'UPDATE_TEST',
        '-O',
        join(process.cwd(), 'native/orca-mac-update/main.swift'),
        '-o',
        bin
      ],
      { stdio: 'pipe' }
    )
    const allowXml =
      '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Partitions</key><array><string>apple-tool:</string><string>apple:</string></array></dict></plist>'
    const denyXml =
      '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Partitions</key><array><string>teamid:1234567890</string></array></dict></plist>'
    const xmlFile = join(root, 'allow.plist')
    const binFile = join(root, 'allow-bin.plist')
    await writeFile(xmlFile, allowXml)
    execFileSync('/usr/bin/plutil', ['-convert', 'binary1', '-o', binFile, xmlFile])
    const binaryHex = (await readFile(binFile)).toString('hex')
    const openStep = '{ Partitions = ("apple-tool:"); }'
    const check = (label: string): boolean => {
      try {
        execFileSync(bin, ['partition-check', label], { stdio: 'pipe' })
        return true
      } catch {
        return false
      }
    }

    expect(check(Buffer.from(allowXml, 'utf8').toString('hex'))).toBe(true)
    expect(check(`  ${Buffer.from(allowXml, 'utf8').toString('hex').toUpperCase()}\n`)).toBe(true)
    expect(check(allowXml)).toBe(true)
    expect(check(Buffer.from(denyXml, 'utf8').toString('hex'))).toBe(false)
    expect(check(denyXml)).toBe(false)
    expect(check(binaryHex)).toBe(false)
    expect(check(openStep)).toBe(false)
    expect(check(Buffer.from(openStep, 'utf8').toString('hex'))).toBe(false)
    expect(check(`${Buffer.from(allowXml, 'utf8').toString('hex')}0`)).toBe(false)
    expect(check('not-hex-apple-tool:')).toBe(false)
    expect(check(Buffer.from('not-a-plist apple-tool:', 'utf8').toString('hex'))).toBe(false)
    expect(check('')).toBe(false)
  },
  30000
)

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
    destination: {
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
    }
  }
  expect(channel.reason('release', 'interactive', current, version, false)).toBe('available')
  expect(channel.reason('release', 'interactive', current, version, true)).toBe('mac-source')
  expect(channel.reason('local', 'interactive', current, version, false)).toBe('mac-source')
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

it.runIf(process.platform === 'darwin')(
  'handles macOS local and pinned build regressions without opening .dmg on non-native builds',
  async () => {
    const { UpdaterSetup } = await import('../../lifecycle/updater-setup')
    class DownloadHost extends UpdaterSetup {
      readonly autoDownloadMock = vi.fn(async () => [])
      constructor(kind: 'native' | 'local-resign' | 'manual') {
        super()
        this.autoUpdaterInitialized = true
        this.autoUpdater = {
          autoInstallOnAppQuit: false,
          allowDowngrade: false,
          disableDifferentialDownload: false,
          allowPrerelease: false,
          downloadUpdate: this.autoDownloadMock
        } as never
        this.currentStatus = { state: 'available', version, changelog: null }
        this.availableVersion = version
        this.macChannel.capability =
          kind === 'native'
            ? { kind: 'native', reason: 'available' }
            : kind === 'local-resign'
              ? {
                  kind: 'local-resign',
                  reason: 'available',
                  destination: {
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
                  }
                }
              : { kind: 'manual', reason: 'mac-signature' }
      }
      override async refreshMacCapability(): Promise<void> {}
      setLocal(): void {
        this.activeUpdateSource = 'local'
      }
      setPinned(): void {
        this.isPinnedBuildActive = true
      }
    }

    // Native + local build keeps existing exemption and proceeds to autoUpdater.downloadUpdate.
    const nativeLocal = new DownloadHost('native')
    nativeLocal.setLocal()
    nativeLocal.downloadUpdate()
    await new Promise((r) => setTimeout(r, 20))
    expect(nativeLocal.autoDownloadMock).toHaveBeenCalledTimes(1)
    expect(openExternalMock).not.toHaveBeenCalled()

    // local-resign + local build errors cleanly and never opens browser .dmg.
    const resignLocal = new DownloadHost('local-resign')
    resignLocal.setLocal()
    resignLocal.downloadUpdate()
    await new Promise((r) => setTimeout(r, 20))
    expect(resignLocal.getUpdateStatus().state).toBe('error')
    expect(resignLocal.autoDownloadMock).not.toHaveBeenCalled()
    expect(openExternalMock).not.toHaveBeenCalled()

    // manual + pinned build errors cleanly and never triggers shell.openExternal(.dmg).
    const manualPinned = new DownloadHost('manual')
    manualPinned.setPinned()
    manualPinned.downloadUpdate()
    await new Promise((r) => setTimeout(r, 20))
    expect(manualPinned.getUpdateStatus().state).toBe('error')
    expect(manualPinned.autoDownloadMock).not.toHaveBeenCalled()
    expect(openExternalMock).not.toHaveBeenCalled()

    // local-resign + pinned build also refuses cleanly without opening browser .dmg.
    const resignPinned = new DownloadHost('local-resign')
    resignPinned.setPinned()
    resignPinned.downloadUpdate()
    await new Promise((r) => setTimeout(r, 20))
    expect(resignPinned.getUpdateStatus().state).toBe('error')
    expect(openExternalMock).not.toHaveBeenCalled()
  }
)

it.runIf(process.platform === 'darwin')(
  'drives local-resign 99% -> downloaded -> install/abort lifecycle and guards uncertain COMMIT without retryAction: install',
  async () => {
    const { UpdaterSetup } = await import('../../lifecycle/updater-setup')
    const stagedStub: Staged = {
      root: join(root, '.nipcat-update-stub'),
      candidate: join(root, '.nipcat-update-stub/payload/Orca.app'),
      newID: '1:3',
      newHash: 'd'.repeat(40),
      manifest,
      destination: {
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
      }
    }
    class ResignFlowHost extends UpdaterSetup {
      readonly emitted: unknown[] = []
      refreshCount = 0
      constructor() {
        super()
        this.autoUpdaterInitialized = true
        this.autoUpdater = { autoInstallOnAppQuit: true } as never
        this.currentStatus = { state: 'available', version, changelog: null }
        this.availableVersion = version
        this.macChannel.capability = {
          kind: 'local-resign',
          reason: 'available',
          destination: stagedStub.destination
        }
      }
      override async refreshMacCapability(): Promise<void> {
        this.refreshCount++
      }
      protected override sendStatus(status: UpdateStatus, opts?: { force?: boolean }): void {
        this.emitted.push(status)
        super.sendStatus(status, opts)
      }
      protected override async preflightMacInstall(): Promise<boolean> {
        return true
      }
      getChannel(): MacUpdateChannel {
        return this.macChannel
      }
      async runInstall(): Promise<void> {
        await this.performQuitAndInstall('manual')
      }
    }

    const host = new ResignFlowHost()
    const channel = host.getChannel()
    vi.spyOn(channel, 'download').mockImplementation(async (_cur, _ver, progress) => {
      progress(50)
      progress(99)
      ;(channel as unknown as { staged: Staged | null }).staged = stagedStub
      return true
    })

    host.downloadUpdate()
    await new Promise((r) => setTimeout(r, 30))
    expect(host.emitted).toContainEqual({ state: 'downloading', version, percent: 99 })
    expect(host.getUpdateStatus()).toMatchObject({ state: 'downloaded', version })
    expect(channel.ready).toBe(true)

    // Pre-COMMIT failure keeps retryAction: 'install' with accurate non-session-prep copy.
    vi.spyOn(channel, 'install').mockRejectedValueOnce(
      new Error('Application or signing key changed.')
    )
    await host.runInstall()
    const preCommitError = host.getUpdateStatus()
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
    const refreshesBefore = host.refreshCount
    await host.runInstall()
    const uncertainError = host.getUpdateStatus()
    expect(uncertainError).toMatchObject({
      state: 'error',
      version,
      retryable: false
    })
    expect('retryAction' in uncertainError ? uncertainError.retryAction : undefined).toBeUndefined()
    expect(host.refreshCount).toBeGreaterThan(refreshesBefore)
    expect(channel.reason('release', 'interactive', current, version)).toBe('mac-recovery')
  }
)

it.runIf(process.platform === 'darwin')(
  'refreshes mac capability on required team update offers so rolled_back versions do not re-download',
  async () => {
    const { UpdaterSetup } = await import('../../lifecycle/updater-setup')
    class RequiredRollbackHost extends UpdaterSetup {
      refreshCalls = 0
      readonly channelDownload = vi.fn(async () => false)
      constructor() {
        super()
        this.autoUpdaterInitialized = true
        this.getTeamUpdatePolicy = () => ({ orgIds: ['org'], minimumVersion: version })
        this.teamUpdateApproval = {
          policy: { orgIds: ['org'], minimumVersion: version },
          tags: [`v${version}`]
        }
        this.availableVersion = version
        this.macChannel.capability = {
          kind: 'local-resign',
          reason: 'available',
          destination: {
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
          }
        }
        vi.spyOn(this.macChannel, 'download').mockImplementation(this.channelDownload)
      }
      override async refreshMacCapability(): Promise<void> {
        this.refreshCalls++
        // Simulate recoveryRequired(target, availableVersion) finding a rolled_back journal for this version.
        this.macChannel.capability = { kind: 'manual', reason: 'mac-recovery' }
      }
      offer(): void {
        this.publishUpdateOffer(
          { state: 'available', version, changelog: null },
          { eligible: true, backgroundCheck: true }
        )
      }
    }

    const host = new RequiredRollbackHost()
    host.offer()
    await new Promise((r) => setTimeout(r, 30))
    expect(host.refreshCalls).toBe(1)
    expect(host.channelDownload).not.toHaveBeenCalled()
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
