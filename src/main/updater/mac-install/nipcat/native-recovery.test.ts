import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  copyFile,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { spawnProcess } from '@orca/process-host'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  coordinationDir,
  recoverMacLaunch
} from '#shared/remote-runtime/serve-supervisor/mac-update-ticket'
import { directoryIdentity, readMacTicket } from '../../../startup/mac-update-prelock'

let root: string
let dir: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'nipcat-native-')))
  dir = coordinationDir(root)
  await mkdir(dir, { recursive: true, mode: 0o700 })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function buildTestHelper(): string {
  const bin = join(root, 'orca-mac-update-test')
  execFileSync(
    '/usr/bin/swiftc',
    [
      '-j',
      '2',
      '-D',
      'UPDATE_TEST',
      join(process.cwd(), 'native/orca-mac-update/main.swift'),
      '-o',
      bin
    ],
    { stdio: 'pipe', timeout: 30000 }
  )
  return bin
}

const keychain = process.env.ORCA_UPDATE_DRILL_KEYCHAIN
const signer = process.env.ORCA_UPDATE_DRILL_SIGNER

it.runIf(process.platform === 'darwin' && keychain && signer)(
  'replays a crashed writer, stopping only the bound hung trial before restoring the signed backup',
  async () => {
    if (
      !keychain ||
      !signer ||
      !signer.startsWith('Orca L2 Drill ') ||
      !/\/\.cache\/orca-mac-update-v2-drill\/[^/]+\/drill\.keychain-db$/.test(keychain) ||
      (await realpath(keychain)) !== keychain
    ) {
      throw new Error('Expected an isolated drill identity')
    }
    const bin = buildTestHelper()
    const target = join(root, 'Orca.app')
    const staging = join(root, '.nipcat-update-drill')
    const payload = join(staging, 'payload')
    const candidate = join(payload, 'Orca.app')
    const profile = join(root, 'profile')
    const txid = randomUUID()
    const nonce = randomUUID()
    await mkdir(profile)
    await mkdir(staging, { mode: 0o700 })
    await writeFile(join(staging, 'transaction-id'), txid, { mode: 0o600 })
    const executable = join(target, 'Contents/MacOS/Orca')
    for (const bundle of [candidate, target]) {
      const macOS = join(bundle, 'Contents/MacOS')
      await mkdir(macOS, { recursive: true })
      await copyFile(bin, join(macOS, 'Orca'))
      await writeFile(
        join(bundle, 'Contents/Info.plist'),
        `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.nipcat.update-drill</string><key>CFBundleExecutable</key><string>Orca</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`
      )
    }
    await copyFile(bin, join(target, 'Contents/MacOS/orca-mac-update'))
    execFileSync(
      '/usr/bin/codesign',
      ['--timestamp=none', '--force', '--keychain', keychain, '-s', signer, candidate],
      { timeout: 10000, stdio: 'pipe' }
    )
    const original = JSON.parse(
      execFileSync(bin, ['inspect', '--deep', candidate], { encoding: 'utf8', timeout: 10000 })
    )
    const plan = {
      schema: 2,
      txid,
      nonce,
      target,
      candidate,
      profile,
      pid: process.pid,
      version: '2',
      parentID: directoryIdentity(root),
      rootID: directoryIdentity(staging),
      payloadID: directoryIdentity(payload),
      oldID: directoryIdentity(candidate),
      newID: directoryIdentity(target),
      oldHash: original.cdhash,
      newHash: 'corrupted',
      fingerprint: original.fingerprint
    }
    const path = join(dir, `nipcat-v2-${plan.parentID}-Orca.app.json`)
    const claim = `--nipcat-update=${txid}:${nonce}`
    const hang = (args: string[], daemon = false) =>
      spawnProcess({
        program: executable,
        args: ['hang', ...args],
        stdio: 'pipe',
        env: {
          HOME: root,
          ORCA_BACKGROUND_LAUNCH: '1',
          ...(daemon ? { ELECTRON_RUN_AS_NODE: '1' } : {})
        }
      })
    const trial = hang([claim, `--user-data-dir=${profile}`])
    const other = hang(['--user-data-dir=other'], true)
    try {
      const [[started]] = await Promise.all([
        once(trial.stdout, 'data'),
        once(other.stdout, 'data')
      ])
      const instance = { pid: trial.pid, start: Number(started), executable }
      await writeFile(
        path,
        JSON.stringify({
          plan,
          instance,
          writerPID: process.pid,
          writerStart: 1,
          cleanupPending: false,
          state: 'trial',
          reason: ''
        }),
        { mode: 0o600 }
      )
      const stopped = once(trial, 'exit')
      expect(await recoverMacLaunch(target, 'cli', root)).toBe('relaunch')
      expect(await stopped).toEqual([null, 'SIGKILL'])
      expect(readMacTicket(target, root)?.state).toBe('rolled_back')
      expect(directoryIdentity(target)).toBe(plan.oldID)
      expect(directoryIdentity(candidate)).toBe(plan.newID)
      expect(await recoverMacLaunch(target, 'cli', root)).toBe('allow')
      expect(other.exitCode).toBeNull()
      expect(other.signalCode).toBeNull()
      if (!other.pid) {
        throw new Error('Missing daemon PID')
      }
      expect(process.kill(other.pid, 0)).toBe(true)
    } finally {
      for (const child of [trial, other]) {
        if (child.exitCode === null && child.signalCode === null) {
          const stopped = once(child, 'exit')
          child.kill('SIGKILL')
          await stopped
        }
      }
    }
    const neighbor = join(root, '.nipcat-update-neighbor')
    await mkdir(neighbor)
    await writeFile(join(neighbor, 'sentinel'), 'keep')
    await writeFile(join(staging, `installer-${randomUUID()}`), 'aborted attempt')
    await writeFile(join(staging, `installer-${txid}`), 'retry')
    const pending = {
      plan: { ...plan, oldID: plan.newID, newID: plan.oldID, newHash: plan.oldHash },
      writerPID: process.pid,
      writerStart: 1,
      cleanupPending: true,
      state: 'done',
      reason: 'cleanup_pending'
    }
    await writeFile(path, JSON.stringify(pending))
    await rm(join(candidate, 'Contents/Info.plist'))
    const recover = (): void => {
      execFileSync(bin, ['recover', target, txid], {
        timeout: 10000,
        env: { ORCA_BACKGROUND_LAUNCH: '1', ORCA_UPDATE_TEST_HOME: root }
      })
    }
    const unsafe = join(staging, `installer-${randomUUID()}`)
    await symlink(join(neighbor, 'sentinel'), unsafe)
    recover()
    expect(readMacTicket(target, root)?.cleanupPending).toBe(true)
    await rm(unsafe)
    recover()
    expect(readMacTicket(target, root)?.cleanupPending).toBe(false)
    await expect(readFile(join(staging, 'transaction-id'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    expect(await readFile(join(neighbor, 'sentinel'), 'utf8')).toBe('keep')
  },
  60000
)

it.runIf(process.platform === 'darwin')(
  'reclaims only dead legacy owners and locks before clearing a stale plist',
  async () => {
    const bin = buildTestHelper()
    const check = (): Buffer =>
      execFileSync(bin, ['legacy-idle'], {
        stdio: 'pipe',
        timeout: 5000,
        env: { ...process.env, ORCA_BACKGROUND_LAUNCH: '1', ORCA_UPDATE_TEST_HOME: root }
      })
    const owners = join(dir, 'shipit-staging-owners')
    const cache = join(root, 'Library/Caches/com.stablyai.orca.ShipIt')
    const plist = join(cache, 'ShipItState.plist')
    const lock = join(dir, 'install.lock')
    await mkdir(owners)
    await mkdir(cache, { recursive: true })
    await writeFile(plist, 'stale')
    for (const data of ['{', JSON.stringify({ pid: process.pid })]) {
      await writeFile(lock, data)
      expect(check).toThrow()
      expect(await readFile(lock, 'utf8')).toBe(data)
      await rm(lock)
    }
    const live = join(owners, String(process.pid))
    await writeFile(live, '')
    expect(check).toThrow()
    await rm(live)
    const dead = join(owners, '99999999')
    for (const path of [lock, dead]) {
      await symlink(plist, path)
      expect(check).toThrow()
      await rm(path)
    }
    expect(await readFile(plist, 'utf8')).toBe('stale')
    await writeFile(dead, '')
    await writeFile(lock, JSON.stringify({ pid: 99999999 }))
    check()
    check()
    for (const path of [lock, dead, plist]) {
      await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  },
  45000
)

it.runIf(process.platform === 'darwin')(
  'validates partition labels and classifies GUI vs long-lived daemon/tool processes in orca-mac-update',
  async () => {
    const bin = buildTestHelper()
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

    const B = '/Applications/Orca.app'
    const C = 'Contents'
    const R = `${B}/${C}/Resources`
    const U = `${R}/app.asar.unpacked/out`
    const classify = (rel: string, args: { argv: string[]; envp: string[] } | null): string =>
      execFileSync(bin, ['classify-case', B, rel, args === null ? 'null' : JSON.stringify(args)], {
        encoding: 'utf8'
      }).trim()
    const run = (argv: string[], envp: string[] = []) => ({ argv, envp })
    const N = ['ELECTRON_RUN_AS_NODE=1']
    const H = `${C}/Frameworks/Orca Helper.app/${C}/MacOS/Orca Helper`
    const HR = `${C}/Frameworks/Orca Helper (Renderer).app/${C}/MacOS/Orca Helper (Renderer)`
    const O = `${C}/MacOS/Orca`
    const uConn = ['', 'Users', 'foo', 'connectors', 'bar.txt'].join('/')
    const uDaemon = ['', 'Users', 'foo', 'src', 'daemon-entry.js'].join('/')
    const tmpCli = `--user-data-dir=${['', 'tmp', 'out', 'cli', 'profile'].join('/')}`
    const cases: [string, { argv: string[]; envp: string[] } | null, 'gui' | 'allow'][] = [
      [O, run(['Orca', '--user-data-dir=profile']), 'gui'],
      [O, null, 'gui'],
      [O, run(['Orca', uConn]), 'gui'],
      [O, run(['Orca', uDaemon]), 'gui'],
      [O, run(['Orca', tmpCli]), 'gui'],
      [HR, run(['Orca Helper (Renderer)', '--type=renderer']), 'gui'],
      [H, run(['Orca Helper', '--type=gpu-process']), 'gui'],
      [H, run(['Orca Helper', '--type=utility', '--foo=daemon-entry.js']), 'gui'],
      [`${C}/Resources/Orca Menu Bar.app/${C}/MacOS/orca-menu-bar`, run([]), 'gui'],
      [`${C}/Resources/Orca Computer Use.app/${C}/MacOS/orca-computer-use-macos`, run([]), 'gui'],
      [`${C}/Resources/bin/orca-sidecar`, run(['orca-sidecar', 'watch']), 'gui'],
      [O, run(['Orca', `${R}/connectors/ex/mcp-server.mjs`], N), 'allow'],
      [O, run(['Orca', `${U}/main/plugin-host-entry.js`], N), 'allow'],
      [O, run(['Orca', `${U}/cli/index.js`, 'mcp']), 'allow'],
      [H, run(['Orca Helper', '--max-semi-space-size=4', `${U}/main/daemon-entry.js`], N), 'allow'],
      [H, run(['Orca Helper', `${U}/main/daemon-entry.js`]), 'allow'],
      [`${C}/Resources/bin/orca-terminal-host`, run([]), 'allow'],
      [`${C}/MacOS/orca-provider-exec`, run([]), 'allow'],
      [`${C}/Helpers/Orca Agents.app/${C}/MacOS/Orca Agents`, run(['Orca Agents']), 'allow'],
      [
        `${C}/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler`,
        run([]),
        'allow'
      ],
      [`${C}/MacOS/orca-process-query`, run([]), 'allow']
    ]
    for (const [rel, args, expected] of cases) {
      expect(classify(rel, args), rel).toBe(expected)
    }

    const parseRaw = (argc: number, body: string): string => {
      const buf = Buffer.concat([Buffer.from(new Int32Array([argc]).buffer), Buffer.from(body)])
      return execFileSync(bin, ['parse-procargs', buf.toString('hex')], { encoding: 'utf8' }).trim()
    }
    expect(parseRaw(2, '/app/Orca\0\0/app/Orca\0')).toBe('null')
    expect(
      JSON.parse(
        parseRaw(2, '/app/Orca\0\0/app/Orca\0--gui\0\0\0\0pfz=0x1\0ELECTRON_RUN_AS_NODE=1\0')
      )
    ).toEqual({ argv: ['/app/Orca', '--gui'], envp: [] })
    expect(
      JSON.parse(
        parseRaw(1, '/app/Orca\0\0/app/Orca\0FOO=1\0ELECTRON_RUN_AS_NODE=1\0\0\0pfz=0x1\0')
      )
    ).toEqual({ argv: ['/app/Orca'], envp: ['FOO=1', 'ELECTRON_RUN_AS_NODE=1'] })
  },
  30000
)
