import { win32 } from 'node:path'
import { afterEach, assert, expect, it, vi } from 'vitest'
import {
  mintDocPreviewGrant,
  resolveCanonicalDocPreviewPath,
  resolveDocPreviewTargetPath,
  revokeAllDocPreviewGrants
} from '../../../src/main/browser/document-preview/doc-preview-grant-registry'
import { resolveTerminalAbsolutePath } from '../../../src/main/runtime/terminal/terminal-file-path'
import { buildDocPreviewGrantRequest } from '../../../src/renderer/src/lib/browser/documents/doc-preview-grants'
import { makeState } from '../../../src/renderer/src/runtime/sync-runtime-graph/testing/sync-runtime-graph-test-harness'
import { makeWorktree } from '../../../src/renderer/src/store/slices/worktrees/worktree.test-fixture'

vi.mock('@/lib/workspace/ownership/worktree-runtime-owner', () => ({
  runtimeEnvironmentIdOrLocalUnlessTwin: () => 'env-remote'
}))

afterEach(() => revokeAllDocPreviewGrants())

it.each(['Z:\\Summary.html', 'Z:\\Reports\\Summary.html'])(
  'round-trips an external preview on another drive at %s',
  async (file) => {
    const worktreePath = 'D:/bots/review'
    const state = makeState({
      getKnownWorktreeById: (id) => makeWorktree({ id, repoId: 'repo-1', path: worktreePath })
    })
    const request = buildDocPreviewGrantRequest(state, 'wt-1', file)
    assert.isNotNull(request)
    const grant = mintDocPreviewGrant({ ...request, browserPageId: 'page-1' })
    const target = resolveDocPreviewTargetPath(grant, grant.entryRelativePath)
    assert.isNotNull(target)
    const canonical = await resolveCanonicalDocPreviewPath(grant, target, async (expanded) => {
      const path = resolveTerminalAbsolutePath({ base: worktreePath, expanded, worktreePath })
      if (!path) {
        throw new Error('Unresolved host path')
      }
      return win32.normalize(path)
    })
    expect(canonical).toBe(file)
  }
)
