import { writeFileSync } from 'node:fs'
import { BOT_FOCUS_MECHANICAL_SEAMS } from './nipcat-sync-resolve-bot-focus.mjs'

export const ALLOWED_MECHANICAL_SEAMS = Object.freeze({
  ...BOT_FOCUS_MECHANICAL_SEAMS
})

/**
 * Resolves a single allowlisted file from its clean `ours` stage (`:2:<path>`).
 * Returns `{ ok: true, content }` only when a unique anchor exists and no duplicate mount is present.
 */
export function resolveMechanicalSeamContent(filePath, oursContent) {
  const resolver = ALLOWED_MECHANICAL_SEAMS[filePath]
  if (!resolver) {
    return { ok: false, reason: 'not-allowlisted' }
  }
  return resolver(oursContent)
}

/**
 * Attempts deterministic auto-resolution during `git cherry-pick` ONLY when:
 * 1. Every conflicted path is in ALLOWED_MECHANICAL_SEAMS;
 * 2. Every conflicted path has a valid `:2:<path>` (ours) stage (not a delete/modify conflict);
 * 3. Every resolver succeeds uniquely and leaves zero conflict markers.
 */
export function tryAutoResolveCherryPick(git, conflictedFiles) {
  if (!conflictedFiles.length) {
    return { resolved: false, reason: 'no-conflicts', files: [] }
  }
  const planned = []
  for (const filePath of conflictedFiles) {
    if (!Object.hasOwn(ALLOWED_MECHANICAL_SEAMS, filePath)) {
      return { resolved: false, reason: `unallowlisted:${filePath}`, files: [] }
    }
    let oursContent
    try {
      oursContent = git('show', `:2:${filePath}`)
    } catch {
      return { resolved: false, reason: `missing-ours-stage:${filePath}`, files: [] }
    }
    const result = resolveMechanicalSeamContent(filePath, oursContent)
    if (!result.ok || /<{7}|={7}|>{7}/u.test(result.content)) {
      return {
        resolved: false,
        reason: `${filePath}:${result.reason ?? 'invalid-output'}`,
        files: []
      }
    }
    planned.push({ filePath, content: result.content })
  }
  for (const { filePath, content } of planned) {
    writeFileSync(filePath, content, 'utf8')
    git('add', '--', filePath)
  }
  return { resolved: true, reason: 'resolved', files: planned.map((entry) => entry.filePath) }
}
