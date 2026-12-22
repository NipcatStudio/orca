import { closeTestStores, createStore, testState, writeDataFile } from '../persistence-test-harness'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { rmSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { getDefaultPersistedState } from '../../../shared/orca-profiles/constants'

vi.mock('electron', () => ({
  app: { getPath: () => testState.dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext: string) => Buffer.from(plaintext, 'utf-8'),
    decryptString: (ciphertext: Buffer) => ciphertext.toString('utf-8')
  }
}))

vi.mock('../../telemetry/client', () => ({ track: vi.fn() }))

import { readWindowsCpuAffinityConfig } from '../../windows/windows-cpu-affinity'

describe('Windows agent affinity persistence', () => {
  afterEach(async () => {
    await closeTestStores()
    rmSync(testState.dir, { recursive: true, force: true })
  })
  it('normalizes live changes and saved masks at the same boundary', async () => {
    testState.dir = mkdtempSync(join(tmpdir(), 'affinity-'))
    const defaults = getDefaultPersistedState(testState.dir)
    writeDataFile({
      ...defaults,
      settings: { ...defaults.settings, windowsAgentCpuAffinityMask: 42 }
    })
    const store = await createStore()
    expect(store.getSettings().windowsAgentCpuAffinityMask).toBeUndefined()
    expect(readWindowsCpuAffinityConfig({}, store.getSettings())).toEqual({ mode: 'disabled' })
    store.updateSettings({
      windowsAgentCpuAffinityMode: 'custom-mask',
      windowsAgentCpuAffinityMask: ' 16-31 '
    })
    expect(store.getSettings().windowsAgentCpuAffinityMask).toBe('16-31')
    store.updateSettings(JSON.parse('{"windowsAgentCpuAffinityMask":42}'))
    expect(store.getSettings().windowsAgentCpuAffinityMask).toBeUndefined()
    store.updateSettings({ windowsAgentCpuAffinityMask: ' 0xffff0000 ' })
    await store.flushPendingOrThrowAsync()
    await closeTestStores()
    const reloaded = await createStore()
    expect(readWindowsCpuAffinityConfig({}, reloaded.getSettings())).toEqual({
      mode: 'custom-mask',
      customMask: '0xffff0000'
    })
  })
})
