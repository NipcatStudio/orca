import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkPluginPanels } from './authoring/plugin-panel-check'

describe('review-viewer declarative panel check', () => {
  // Plugin checks load real files; allow more time than the default on loaded CI.
  it('renders all check scenarios with zero issues and zero warnings', async () => {
    const checks = await checkPluginPanels(resolve('examples/plugins/review-viewer'), {
      appRoot: resolve('.')
    })
    expect(checks).toHaveLength(2)
    for (const check of checks) {
      expect(check.issues).toEqual([])
      expect(check.warnings).toEqual([])
      expect(check.elements).toBeGreaterThan(0)
    }
  }, 30_000)
})
