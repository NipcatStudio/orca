import type { OrcaWorkerApi } from 'orca/worker'
import { Problem, Serial } from './config.ts'
import { hash } from './media.ts'
import { record } from './messages.ts'
import type { SyncOverride } from './sync-policy.ts'

type Storage = Pick<OrcaWorkerApi['storage'], 'get' | 'set' | 'delete'>
const keyFor = (botId: string) => `itemSync.${hash(botId).slice(0, 32)}`

export class ItemOverrides {
  private storage: Storage
  private writes = new Serial()
  constructor(storage: Storage) {
    this.storage = storage
  }
  async read(botId: string) {
    const data = await this.storage.get(keyFor(botId))
    const overrides = new Map<string, 'on' | 'off'>()
    for (const [uid, mode] of Object.entries(record(data))) {
      if (mode === 'on' || mode === 'off') {
        overrides.set(uid, mode)
      }
    }
    return overrides
  }
  set(botId: string, uid: string, mode: SyncOverride) {
    return this.writes.run(async () => {
      const overrides = await this.read(botId)
      if (mode === 'inherit') {
        if (!overrides.delete(uid)) {
          return
        }
      } else {
        overrides.set(uid, mode)
      }
      const key = keyFor(botId)
      const data = Object.fromEntries(overrides)
      if (Buffer.byteLength(JSON.stringify(data)) > 256 * 1024) {
        throw new Problem('Item sync storage is full. Reset unused overrides to Inherit.')
      }
      await (overrides.size ? this.storage.set(key, data) : this.storage.delete(key))
    })
  }
}
