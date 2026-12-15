import type { OrcaWorkerApi } from 'orca/worker'
import { ItemOverrides } from '../src/item-overrides.ts'
import { Runtime } from '../src/main.ts'
import type { TestContext } from 'node:test'
import type { Host } from '../src/config.ts'
export function testHost(
  t: TestContext,
  implementation: { call(name: string, data: Record<string, unknown>): Promise<unknown> }
): Host {
  const api: Host = {
    has: () => true,
    async call() {
      throw new Error('Unexpected host call')
    }
  }
  t.mock.method(api, 'call', implementation.call)
  return api
}

export function memoryStorage() {
  const values = new Map<string, Parameters<OrcaWorkerApi['storage']['set']>[1]>()
  return {
    async get(key: string) {
      return values.get(key) ?? (key === 'profile' ? '11111111-2222-4333-8444-555555555555' : null)
    },
    async set(key: string, value: Parameters<OrcaWorkerApi['storage']['set']>[1]) {
      values.set(key, value)
    },
    async delete(key: string) {
      values.delete(key)
    }
  }
}
export const testOverrides = () => new ItemOverrides(memoryStorage())

export function offlineRuntime(host: Host, minor = 12) {
  const worker = {
    api: { major: 1, minor },
    panels: { post() {} },
    host,
    storage: memoryStorage(),
    secrets: { get: async () => 'offline' },
    log() {}
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: offline settings and receipt tests use only these host, storage, secrets and logging methods.
  return new Runtime(worker as unknown as OrcaWorkerApi)
}
