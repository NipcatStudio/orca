import { satisfiesOrcaEngineRange } from './plugin-manifest-engine-range'
import { describe, expect, it } from 'vitest'
import { parsePluginManifest } from './plugin-manifest'

const base = (extra: Record<string, unknown> = {}) => ({
  manifestVersion: 2,
  id: 'testchan-channel',
  name: 'Testchan channel',
  version: '0.1.0',
  engines: { orca: '>=1.4.309' },
  execution: 'trusted-worker',
  pluginApi: 1,
  main: 'dist/worker.js',
  capabilities: [{ kind: 'bots:channel' }],
  contributes: {
    localChannels: [
      {
        source: 'testchan',
        displayName: 'Testchan',
        linkHosts: ['applink.example.com'],
        capabilities: { outbox: true, leaveThread: true }
      }
    ]
  },
  ...extra
})

describe('contributes.localChannels', () => {
  it('admits stable fork builds at the channel floor without admitting prereleases', () => {
    expect(satisfiesOrcaEngineRange('1.4.309-nipcat.1', '>=1.4.309')).toBe(true)
    expect(satisfiesOrcaEngineRange('1.4.309-rc.1', '>=1.4.309')).toBe(false)
    expect(parsePluginManifest(base({ engines: { orca: '>=1.4.308' } })).ok).toBe(false)
  })

  it('parses a trusted-worker channel declaration and defaults the capabilities it leaves out', () => {
    const parsed = parsePluginManifest(base())
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) {
      return
    }
    expect(parsed.manifest.contributes.localChannels[0]).toMatchObject({
      source: 'testchan',
      displayName: 'Testchan',
      capabilities: {
        outbox: true,
        leaveThread: true,
        askerImages: false,
        itemTopics: false
      }
    })
  })

  it('refuses a channel without the bots:channel capability, its worker, or a unique source', () => {
    const noCapability = parsePluginManifest(base({ capabilities: [] }))
    expect(noCapability.ok).toBe(false)

    const withoutWorker = parsePluginManifest(
      base({ main: undefined, execution: 'trusted-worker' })
    )
    expect(withoutWorker.ok).toBe(false)

    const duplicate = parsePluginManifest(
      base({
        contributes: {
          localChannels: [
            { source: 'testchan', displayName: 'Testchan', capabilities: {} },
            { source: 'testchan', displayName: 'Testchan again', capabilities: {} }
          ]
        }
      })
    )
    expect(duplicate.ok).toBe(false)
    expect(duplicate.ok ? '' : duplicate.error).toContain('duplicate local channel source')
  })

  it('refuses a settings panel it does not contribute, and a source that is not a channel id', () => {
    const missingPanel = parsePluginManifest(
      base({
        contributes: {
          localChannels: [
            {
              source: 'testchan',
              displayName: 'Testchan',
              settingsPanelId: 'missing-settings',
              capabilities: {}
            }
          ]
        }
      })
    )
    expect(missingPanel.ok).toBe(false)

    const badSource = parsePluginManifest(
      base({
        contributes: {
          localChannels: [{ source: 'Testchan!', displayName: 'Testchan', capabilities: {} }]
        }
      })
    )
    expect(badSource.ok).toBe(false)
  })
})
