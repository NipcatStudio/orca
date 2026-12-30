import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  coordinationDir,
  trialArg
} from '#shared/remote-runtime/serve-supervisor/mac-update-ticket'
import { directoryIdentity } from './mac-update-prelock'
import { acquireOrcadInstanceLock } from '../orcad/instance-lock/orcad-instance-lock'
import { createRuntimeTransportMetadata } from '../runtime/rpc/server/runtime-rpc-socket-metadata'
import { admitMacTrial } from './mac-update-legacy'
import { MacTrial } from './mac-update-trial'

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'v1-')))
  const profile = join(home, 'profile')
  const target = join(home, 'Orca.app')
  const dir = coordinationDir(home)
  const root = mkdtempSync(join(home, '.nipcat-update-'))
  const candidate = join(root, 'payload/Orca.app')
  for (const path of [profile, target, candidate, dir]) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
  }
  const nonce = randomUUID()
  const version = '1.4.326-nipcat.4'
  const record = {
    nonce,
    target,
    profile,
    version,
    candidate,
    pid: process.pid,
    state: 'swapped',
    oldID: directoryIdentity(candidate),
    newID: directoryIdentity(target)
  }
  const journal = join(dir, 'nipcat-transaction.json')
  const lock = join(dir, 'install.lock')
  const save = (changes: Record<string, unknown>): void => {
    writeFileSync(journal, JSON.stringify({ ...record, ...changes }), { mode: 0o644 })
  }
  save({})
  writeFileSync(lock, JSON.stringify({ nonce, pid: process.pid }), { mode: 0o600 })
  const claim = `${trialArg}${nonce}`
  const admit = (argv = [claim]) => admitMacTrial(target, profile, version, argv, home)
  return {
    home,
    profile,
    root,
    record,
    dir,
    journal,
    lock,
    save,
    admit,
    claim,
    health: join(root, 'health.json')
  }
}

describe.skipIf(process.platform === 'win32')('incoming v1 macOS update trial', () => {
  let data: ReturnType<typeof fixture>
  beforeEach(() => {
    data = fixture()
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(data.home, { recursive: true, force: true })
  })

  it('requires one UUID, a live writer with matching lock, and both exact swapped directories', () => {
    const { admit, claim, record, save, journal, lock, home } = data
    for (const claims of [
      [claim, claim],
      [`${claim}:${record.nonce}`],
      [`${trialArg}${randomUUID()}`]
    ]) {
      expect(() => admit(claims)).toThrow()
    }
    for (const changes of [
      { state: 'verified' },
      { state: 'committed' },
      { pid: 0 },
      { profile: home },
      { version: 'other' },
      { target: record.candidate },
      { candidate: record.target },
      { newID: record.oldID },
      { oldID: record.newID }
    ]) {
      save(changes)
      expect(() => admit()).toThrow()
    }
    save({ nonce: 'invalid' })
    expect(() => admit([`${trialArg}invalid`])).toThrow()
    rmSync(journal)
    expect(() => admit()).toThrow()
    save({ pid: 2147483647 })
    writeFileSync(lock, JSON.stringify({ nonce: record.nonce, pid: 2147483647 }))
    expect(() => admit()).toThrow()
    save({})
    expect(() => admit()).toThrow()
    rmSync(lock)
    symlinkSync(journal, lock)
    expect(() => admit()).toThrow()
    expect(existsSync(data.health)).toBe(false)
  })

  it('never downgrades even a terminal or malformed v2 ticket to a legacy claim', () => {
    const { dir, home, admit, record, root, claim } = data
    const parentID = directoryIdentity(home)
    const path = join(dir, `nipcat-v2-${parentID}-Orca.app.json`)
    writeFileSync(path, '{', { mode: 0o600 })
    expect(() => admit()).toThrow()
    const txid = randomUUID()
    const ticket = {
      state: 'done',
      writerPID: process.pid,
      writerStart: 1,
      cleanupPending: false,
      plan: { ...record, schema: 2, txid, parentID, rootID: directoryIdentity(root) }
    }
    writeFileSync(path, JSON.stringify(ticket))
    expect(() => admit()).toThrow()
    ticket.state = 'trial'
    writeFileSync(path, JSON.stringify(ticket))
    expect(() => admit([claim])).toThrow()
    expect(admit([`${trialArg}${txid}:${record.nonce}`])).toEqual(ticket)
  })

  it.each([
    'success',
    'RPC failure',
    'lost lock',
    'journal replaced',
    'renderer gone',
    'existing proof'
  ])(
    'requires trusted mount, paint, load and an authenticated runtime before a v1 proof: %s',
    async (scenario) => {
      const { profile, admit, save, record, health, lock, root } = data
      const ticket = admit()
      if (!ticket) {
        throw new Error('Expected a v1 trial')
      }
      const runtimeId = randomUUID()
      const transport = createRuntimeTransportMetadata(profile, process.pid, 'darwin', runtimeId)
      expect(transport.endpoint.startsWith(`${profile}/`)).toBe(true)
      writeFileSync(
        join(profile, 'orca-runtime.json'),
        JSON.stringify({
          pid: process.pid,
          runtimeId,
          authToken: 'fixture',
          transports: [transport]
        }),
        { mode: 0o600 }
      )
      const html = join(profile, 'index.html')
      const url = pathToFileURL(html).href
      const contents = Object.assign(new EventEmitter(), {
        ipc: new EventEmitter(),
        mainFrame: {},
        getURL: () => url
      })
      const window = Object.assign(new EventEmitter(), { webContents: contents })
      let result = 'pending'
      const app = Object.assign(new EventEmitter(), {
        hasSingleInstanceLock: () => true,
        exit: () => {
          result = 'exit'
        }
      })
      const server = createServer((socket) =>
        socket.once('data', (bytes) => {
          const request = JSON.parse(bytes.toString())
          if (scenario === 'journal replaced') {
            save({ nonce: randomUUID() })
          }
          if (scenario === 'lost lock') {
            rmSync(lock)
          }
          if (scenario === 'renderer gone') {
            contents.emit('render-process-gone')
          }
          socket.end(
            `${JSON.stringify({
              id: request.id,
              ok:
                scenario !== 'RPC failure' &&
                request.authToken === 'fixture' &&
                request.method === 'status.get' &&
                request.params.probe === true,
              result: { runtimeId },
              _meta: { runtimeId }
            })}\n`
          )
        })
      )
      const held = acquireOrcadInstanceLock(profile, { role: 'desktop' })
      try {
        await new Promise<void>((resolve, reject) =>
          server.once('error', reject).listen(transport.endpoint, resolve)
        )
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const trial = new MacTrial(ticket, app, () => {
          result = 'released'
        })
        trial.watch(window, html, () => true)
        let polled = false
        trial.complete(runtimeId, () => {
          polled = true
          return true
        })
        save({ state: 'launched' })
        contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url })
        const mount = (senderFrame: object): void => {
          contents.ipc.emit(
            'crashReports:recordBreadcrumb',
            { sender: contents, senderFrame },
            { name: 'renderer_app_mounted' }
          )
        }
        mount({})
        contents.emit('did-finish-load')
        window.emit('ready-to-show')
        await vi.advanceTimersToNextTimerAsync()
        await vi.waitFor(() => expect(polled).toBe(true))
        expect(result).toBe('pending')
        expect(existsSync(health)).toBe(false)
        if (scenario === 'existing proof') {
          writeFileSync(health, 'sentinel')
        }
        mount(contents.mainFrame)
        if (scenario !== 'success') {
          await vi.waitFor(() => expect(result).toBe('exit'))
          if (scenario === 'existing proof') {
            expect(readFileSync(health, 'utf8')).toBe('sentinel')
          } else {
            expect(existsSync(health)).toBe(false)
          }
          return
        }
        await vi.waitFor(() => expect(existsSync(health)).toBe(true))
        expect(JSON.parse(readFileSync(health, 'utf8'))).toEqual({
          nonce: record.nonce,
          version: record.version,
          bundlePath: record.target
        })
        expect(result).toBe('pending')
        save({ state: 'verified' })
        rmSync(root, { recursive: true })
        rmSync(lock)
        await vi.waitFor(() => expect(result).toBe('released'), { timeout: 3000 })
      } finally {
        app.emit('before-quit')
        vi.useRealTimers()
        held.release()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }
  )
})
