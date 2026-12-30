import type { App, BrowserWindow, IpcMainEvent } from 'electron'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { directoryIdentity, readMacTicket, type MacTicket } from '#shared/updater/mac-update-ticket'
import { isProcessAlive } from '#shared/remote-runtime/serve-supervisor/serve-bundle-coordination'
import { ownsOrcadProfileDirectory } from '../orcad/instance-lock/orcad-instance-lock-hold'
import { legacyTrialState, type DesktopTrial } from './mac-update-legacy'

let trial: MacTrial | undefined

export function publishTrialHealth(root: string, txid: string, proof: string): void {
  const marker = openSync(
    join(root, 'transaction-id'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  )
  try {
    const info = fstatSync(marker)
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077 ||
      info.size !== 36 ||
      readFileSync(marker, 'utf8') !== txid
    ) {
      throw new Error('Invalid trial marker')
    }
  } finally {
    closeSync(marker)
  }
  writeHealth(root, proof, false)
}

function writeHealth(root: string, proof: string, exclusive: boolean): void {
  const temp = join(root, `health-${randomUUID()}`)
  const descriptor = openSync(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600
  )
  try {
    try {
      writeFileSync(descriptor, proof)
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    const health = join(root, 'health.json')
    if (exclusive) {
      linkSync(temp, health)
    } else {
      renameSync(temp, health)
      return
    }
  } catch (error) {
    unlinkSync(temp)
    throw error
  }
  try {
    unlinkSync(temp)
  } catch {}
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
  private window?: BrowserWindow
  private navigation = 0
  private loaded = false
  private mounted = false
  private painted = false
  private probing = false
  private sent = false
  private stopped = false
  private ready?: { runtimeId: string; healthy: () => boolean }
  private currentDocument?: () => boolean
  private detach?: () => void
  private readonly timer: NodeJS.Timeout
  private readonly windows = new Set<BrowserWindow>()
  private readonly deadline = performance.now() + 110000

  constructor(
    private readonly ticket: DesktopTrial,
    private readonly app: App,
    private readonly release: () => void
  ) {
    app.on('browser-window-created', this.disable)
    app.once('before-quit', this.fail)
    this.timer = setInterval(() => {
      void this.poll().catch(this.fail)
    }, 150)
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
    clearInterval(this.timer)
    this.app.exit(1)
  }

  watch(window: BrowserWindow, html: string, trusted: () => boolean): void {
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

  private read(): Pick<MacTicket, 'state' | 'instance'> {
    if (!('writerStart' in this.ticket)) {
      return { state: legacyTrialState(this.ticket, this.sent) }
    }
    const { plan, writerPID, writerStart } = this.ticket
    const current = readMacTicket(plan.target)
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
    const current = this.read()
    const ticket = this.ticket
    const legacy = !('writerStart' in ticket)
    if (this.sent && current.state === 'done' && (legacy || current.instance)) {
      this.stopped = true
      clearInterval(this.timer)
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
      !ownsOrcadProfileDirectory(this.ticket.plan.profile) ||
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
      this.probing ||
      this.sent ||
      (!legacy && !current.instance) ||
      !this.ready ||
      !this.loaded ||
      !this.painted ||
      !this.mounted
    ) {
      return
    }
    this.probing = true
    const { plan } = this.ticket
    const { probeTrialRuntime } = await import('./mac-update-trial-rpc')
    await probeTrialRuntime(plan.profile, this.ready.runtimeId)
    if (
      this.stopped ||
      performance.now() > this.deadline ||
      !this.currentDocument?.() ||
      !this.ready.healthy() ||
      !this.app.hasSingleInstanceLock() ||
      !ownsOrcadProfileDirectory(plan.profile)
    ) {
      return this.fail()
    }
    const confirmed = this.read()
    const root = dirname(dirname(plan.candidate))
    if (
      confirmed.state !== 'trial' ||
      directoryIdentity(plan.target) !== plan.newID ||
      directoryIdentity(root) !== plan.rootID
    ) {
      return this.fail()
    }
    const { nonce, profile, target, newID, version } = plan
    if (legacy) {
      writeHealth(root, JSON.stringify({ nonce, version, bundlePath: target }), true)
    } else {
      const { instance } = confirmed
      if (!instance || instance.start !== current.instance?.start) {
        return this.fail()
      }
      const { schema, txid } = ticket.plan
      publishTrialHealth(
        root,
        txid,
        JSON.stringify({ schema, txid, nonce, profile, target, newID, version, instance })
      )
    }
    this.sent = true
  }
}
