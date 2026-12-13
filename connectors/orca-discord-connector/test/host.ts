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
