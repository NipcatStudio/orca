import type { App, BrowserWindow, IpcMainEvent } from 'electron'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, open, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  loadDirectoryIdentity,
  loadMacTicket,
  type MacTicket
} from '#shared/remote-runtime/serve-supervisor/mac-update-ticket'
import { isProcessAlive } from '#shared/remote-runtime/serve-supervisor/serve-bundle-coordination'
import { ownsExactOrcadProfileAsync } from '../orcad/instance-lock/orcad-instance-lock-hold'
import { legacyTrialState, type DesktopTrial } from './mac-update-legacy'

let trial: MacTrial | undefined

type TrialWindow = Pick<NodeJS.EventEmitter, 'once' | 'off'> & {
  webContents: Pick<NodeJS.EventEmitter, 'on' | 'once' | 'off'> & {
    ipc: Pick<NodeJS.EventEmitter, 'on' | 'removeListener'>
    mainFrame: object
    getURL(): string
  }
}
type TrialApp = Pick<App, 'hasSingleInstanceLock' | 'exit'> &
  Pick<NodeJS.EventEmitter, 'on' | 'once' | 'off'>

export async function publishTrialHealth(
  root: string,
  txid: string,
  proof: string,
  confirm: () => Promise<void>
): Promise<void> {
  const marker = await open(
    join(root, 'transaction-id'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  )
  try {
    const info = await marker.stat()
    const buffer = Buffer.alloc(37)
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077 ||
      info.size !== 36 ||
      (await marker.read(buffer)).bytesRead !== 36 ||
      buffer.toString('utf8', 0, 36) !== txid
    ) {
      throw new Error('Invalid trial marker')
    }
  } finally {
    await marker.close()
  }
  await writeHealth(root, proof, false, confirm)
}

async function writeHealth(
  root: string,
  proof: string,
  exclusive: boolean,
  confirm: () => Promise<void>
): Promise<void> {
  const temp = join(root, `health-${randomUUID()}`)
  const descriptor = await open(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600
  )
  try {
    try {
      await descriptor.writeFile(proof)
      await descriptor.sync()
    } finally {
      await descriptor.close()
    }
    await confirm()
    const health = join(root, 'health.json')
    if (exclusive) {
      await link(temp, health)
    } else {
      await rename(temp, health)
      return
    }
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
  await unlink(temp).catch(() => {})
}

export function activeMacTrial(): MacTrial | undefined {
  return trial
}

export function armMacTrial(ticket: DesktopTrial, app: App): void {
  trial = new MacTrial(ticket, app, () => {
    trial = undefined
  })
}

export class MacTrial {
  private window?: TrialWindow
  private navigation = 0
  private loaded = false
  private mounted = false
  private painted = false
  private sent = false
  private stopped = false
  private ready?: { runtimeId: string; healthy: () => boolean }
  private currentDocument?: () => boolean
  private detach?: () => void
  private timer?: NodeJS.Timeout
  private readonly expiry: NodeJS.Timeout
  private readonly windows = new Set<BrowserWindow>()
  private readonly deadline = performance.now() + 110000

  constructor(
    private readonly ticket: DesktopTrial,
    private readonly app: TrialApp,
    private readonly release: () => void
  ) {
    app.on('browser-window-created', this.disable)
    app.once('before-quit', this.fail)
    this.expiry = setTimeout(this.fail, 110000).unref()
    this.schedule(75)
  }

  private schedule(delay: number): void {
    if (this.stopped) {
      return
    }
    this.timer = setTimeout(() => {
      void this.poll()
        .then(() => this.schedule(Math.min(delay * 2, 500)))
        .catch(this.fail)
    }, delay)
    this.timer.unref()
  }

  private readonly disable = (_event: unknown, window: BrowserWindow): void => {
    if (window.isEnabled()) {
      this.windows.add(window)
      window.setEnabled(false)
    }
  }

  private readonly fail = (): void => {
    if (this.stopped) {
      return
    }
    this.stopped = true
    clearTimeout(this.timer)
    clearTimeout(this.expiry)
    this.app.exit(1)
  }

  watch(window: TrialWindow, html: string, trusted: () => boolean): void {
    if (this.window) {
      return
    }
    this.window = window
    const contents = window.webContents
    const url = pathToFileURL(html).href
    const current = (): boolean => this.navigation === 1 && trusted() && contents.getURL() === url
    this.currentDocument = current
    const navigating = (details: Electron.WebContentsDidStartNavigationEventParams): void => {
      if (
        !this.stopped &&
        details.isMainFrame &&
        !details.isSameDocument &&
        (++this.navigation !== 1 || details.url !== url)
      ) {
        this.fail()
      }
    }
    const failed = (
      _event: unknown,
      _code: number,
      _description: string,
      _url: string,
      main: boolean
    ): void => {
      if (main) {
        this.fail()
      }
    }
    contents.on('did-start-navigation', navigating)
    contents.on('did-fail-load', failed)
    contents.once('destroyed', this.fail)
    contents.once('render-process-gone', this.fail)
    window.once('closed', this.fail)
    contents.once('did-finish-load', () => {
      this.loaded = current()
    })
    window.once('ready-to-show', () => {
      this.painted = true
    })
    const mounted = (event: IpcMainEvent, args?: { name?: unknown }): void => {
      if (
        !this.stopped &&
        args?.name === 'renderer_app_mounted' &&
        event.sender === contents &&
        event.senderFrame === contents.mainFrame &&
        current()
      ) {
        this.mounted = true
        contents.ipc.removeListener('crashReports:recordBreadcrumb', mounted)
      }
    }
    contents.ipc.on('crashReports:recordBreadcrumb', mounted)
    this.detach = () => {
      contents.ipc.removeListener('crashReports:recordBreadcrumb', mounted)
      contents.off('did-start-navigation', navigating)
      contents.off('did-fail-load', failed)
      contents.off('destroyed', this.fail)
      contents.off('render-process-gone', this.fail)
      window.off('closed', this.fail)
    }
  }

  complete(runtimeId: string | undefined, healthy: () => boolean): void {
    if (!runtimeId || !this.window || !healthy()) {
      return this.fail()
    }
    this.ready = { runtimeId, healthy }
  }

  private async read(): Promise<Pick<MacTicket, 'state' | 'instance'>> {
    if (!('writerStart' in this.ticket)) {
      return { state: await legacyTrialState(this.ticket, this.sent) }
    }
    const { plan, writerPID, writerStart } = this.ticket
    const current = await loadMacTicket(plan.target)
    if (
      !current ||
      current.plan.txid !== plan.txid ||
      current.plan.nonce !== plan.nonce ||
      current.plan.newID !== plan.newID ||
      current.plan.candidate !== plan.candidate ||
      current.plan.rootID !== plan.rootID ||
      current.plan.profile !== plan.profile ||
      current.plan.version !== plan.version ||
      (current.instance &&
        (current.instance.pid !== process.pid ||
          current.instance.executable !== process.execPath ||
          !Number.isSafeInteger(current.instance.start) ||
          current.instance.start <= 0)) ||
      (current.state === 'trial' &&
        (current.writerPID !== writerPID ||
          current.writerStart !== writerStart ||
          !isProcessAlive(writerPID)))
    ) {
      throw new Error('Lost trial')
    }
    return current
  }

  private async poll(): Promise<void> {
    if (this.stopped) {
      return
    }
    const current = await this.read()
    if (this.stopped) {
      return
    }
    const ticket = this.ticket
    const legacy = !('writerStart' in ticket)
    if (this.sent && current.state === 'done' && (legacy || current.instance)) {
      this.stopped = true
      clearTimeout(this.timer)
      clearTimeout(this.expiry)
      this.app.off('browser-window-created', this.disable)
      this.app.off('before-quit', this.fail)
      this.detach?.()
      this.release()
      for (const window of this.windows) {
        if (!window.isDestroyed()) {
          window.setEnabled(true)
        }
      }
      this.windows.clear()
      return
    }
    if (
      performance.now() > this.deadline ||
      !this.app.hasSingleInstanceLock() ||
      !(await ownsExactOrcadProfileAsync(this.ticket.plan.profile)) ||
      this.stopped ||
      (this.ready && !this.ready.healthy())
    ) {
      return this.fail()
    }
    if (this.sent && current.state === 'accepted') {
      return
    }
    if (current.state !== 'trial') {
      return this.fail()
    }
    if (
      this.sent ||
      (!legacy && !current.instance) ||
      !this.ready ||
      !this.loaded ||
      !this.painted ||
      !this.mounted
    ) {
      return
    }
    const { plan } = this.ticket
    const { probeTrialRuntime } = await import('./mac-update-trial-rpc')
    await probeTrialRuntime(plan.profile, this.ready.runtimeId)
    const root = dirname(dirname(plan.candidate))
    const confirm = async (): Promise<void> => {
      const confirmed = await this.read()
      if (
        confirmed.state !== 'trial' ||
        (!legacy &&
          (!confirmed.instance || confirmed.instance.start !== current.instance?.start)) ||
        (await loadDirectoryIdentity(plan.target)) !== plan.newID ||
        (await loadDirectoryIdentity(root)) !== plan.rootID ||
        !(await ownsExactOrcadProfileAsync(plan.profile)) ||
        this.stopped ||
        performance.now() > this.deadline ||
        !this.currentDocument?.() ||
        !this.ready?.healthy() ||
        !this.app.hasSingleInstanceLock()
      ) {
        throw new Error('Lost update trial before ACK')
      }
    }
    const { nonce, profile, target, newID, version } = plan
    await confirm()
    if (legacy) {
      await writeHealth(root, JSON.stringify({ nonce, version, bundlePath: target }), true, confirm)
    } else {
      const { instance } = current
      const { schema, txid } = ticket.plan
      await publishTrialHealth(
        root,
        txid,
        JSON.stringify({ schema, txid, nonce, profile, target, newID, version, instance }),
        confirm
      )
    }
    this.sent = true
  }
}
