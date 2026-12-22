import { describe, expect, it } from 'vitest'
import { parseOrcaYaml } from './workspace-setup/orca-yaml'
import {
  normalizeCustomWorktreeCreator,
  normalizeRepoWorktreeCreator
} from './worktree-creator-config'
import {
  computeWorktreeCreatorFingerprint,
  selectWorktreeCreator
} from '../main/workspaces/worktree-creation/creator-selection'

describe('worktree creator configuration', () => {
  it('normalizes YAML and retains shared directories', () => {
    const parsed = parseOrcaYaml(
      'worktree:\n  sharedDirectories: [cache]\n  creator:\n    command: [node, creator.js]\n    supportsDryRun: true'
    )
    expect(parsed?.worktree).toEqual({
      sharedDirectories: ['cache'],
      creator: { command: ['node', 'creator.js'], supportsDryRun: true }
    })
  })
  it.each([[], [''], ['node', 2], ['x'.repeat(8193)], Array(129).fill('x'), ['node\0']])(
    'rejects invalid argv %j',
    (command) => {
      expect(() => normalizeCustomWorktreeCreator({ command })).toThrow()
    }
  )
  it.each([
    { timeoutMs: -1 },
    { idleTimeoutMs: '1' },
    { supportsDryRun: 1 },
    { env: { 'bad=x': 'y' } },
    { unknown: true },
    { materializationMode: 'copy' }
  ])('rejects malformed options %j', (options) => {
    expect(() => normalizeCustomWorktreeCreator({ command: ['node'], ...options })).toThrow()
  })
  it('rejects invalid YAML creators instead of dropping their security policy', () => {
    expect(() => parseOrcaYaml('worktree:\n  creator:\n    command: echo hi')).toThrow()
  })
  it('fingerprints normalized fields independently of input key ordering', () => {
    expect(computeWorktreeCreatorFingerprint({ command: ['node'], env: { B: '2', A: '1' } })).toBe(
      computeWorktreeCreatorFingerprint({ env: { A: '1', B: '2' }, command: ['node'] })
    )
  })
  it('requires an exact local approval and exposes the normalized preview', () => {
    const config = { command: ['node', 'creator.js'] }
    const fingerprint = computeWorktreeCreatorFingerprint(config)
    expect(() => selectWorktreeCreator(undefined, config)).toThrow(
      expect.objectContaining({
        code: 'creator_approval_required',
        data: { fingerprint, command: config.command }
      })
    )
    expect(
      selectWorktreeCreator({ mode: 'auto', approvedYamlCreatorFingerprint: fingerprint }, config)
    ).toEqual(config)
    expect(() =>
      selectWorktreeCreator(
        { mode: 'auto', approvedYamlCreatorFingerprint: fingerprint },
        { command: ['other'] }
      )
    ).toThrow()
  })
  it('prefers local custom commands and delegates ReFS host selection', () => {
    expect(
      selectWorktreeCreator(
        { mode: 'custom', custom: { command: ['local'] } },
        { command: ['repo'] }
      )
    ).toEqual({ command: ['local'] })
    expect(selectWorktreeCreator({ mode: 'default' }, { command: ['repo'] })).toBeUndefined()
    expect(selectWorktreeCreator({ mode: 'windows-refs-cow' })).toBeUndefined()
    expect(selectWorktreeCreator({ mode: 'auto', custom: { command: ['local'] } })).toEqual({
      command: ['local']
    })
    expect(() =>
      normalizeRepoWorktreeCreator({ mode: 'custom', approvedYamlCreatorFingerprint: 'bad' })
    ).toThrow()
  })
})
