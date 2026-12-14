import type { OrcaWorkerApi } from 'orca/worker'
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

export function offlineRuntime(host: Host) {
  const worker = {
    host,
    storage: { get: async () => '11111111-2222-4333-8444-555555555555', delete: async () => {} },
    secrets: { get: async () => 'offline' },
    log() {}
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: offline settings and receipt tests use only these host, storage, secrets and logging methods.
  return new Runtime(worker as unknown as OrcaWorkerApi)
}
