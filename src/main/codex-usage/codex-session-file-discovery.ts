import { basename, join } from 'node:path'
import { existsSync } from 'node:fs'
import { realpath, readdir, stat } from 'node:fs/promises'
import {
  getOrcaManagedCodexHomePath,
  getSystemCodexHomePath
} from '../codex/configuration/homes/codex-home-paths'
import { parseCodexRolloutThreadId } from '../codex/history/rollouts/codex-rollout-thread-id'
import {
  getCodexAccountHomeSessionDirectories,
  ownedCodexSessionDirectories
} from '../codex/history/rollouts/codex-account-home-discovery'
import { listGuestCodexAccountHomes } from '../codex-accounts/managed-homes/guest-codex-account-homes'
import { getLegacyCopiedCodexSessionBridgeScanPreference } from '../codex/history/bridges/codex-session-bridge'
import { normalizeFsPath } from '../usage/worktree-attribution/usage-path-comparison'
import { isDefinitiveAbsence } from '../../shared/errors/definitive-filesystem-absence'

const YIELD_EVERY_DISCOVERY_ENTRIES = 100

export async function canonicalizePath(pathValue: string): Promise<string> {
  try {
    const resolved = await realpath(pathValue)
    return normalizeFsPath(resolved)
  } catch {
    return normalizeFsPath(pathValue)
  }
}

export async function yieldToEventLoop(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
}

async function walkJsonlFiles(
  dirPath: string,
  progress: { entriesVisited: number } = { entriesVisited: 0 }
): Promise<string[]> {
  const entries = await readdir(dirPath, { withFileTypes: true }).catch((error: unknown) => {
    if (isDefinitiveAbsence(error)) {
      return []
    }
    throw error
  })
  const files: string[] = []

  for (const entry of entries) {
    progress.entriesVisited += 1
    if (progress.entriesVisited % YIELD_EVERY_DISCOVERY_ENTRIES === 0) {
      await yieldToEventLoop()
    }
    const fullPath = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      appendDiscoveredFiles(files, await walkJsonlFiles(fullPath, progress))
      continue
    }
    if (entry.isFile() && isCodexSessionRolloutFileName(entry.name)) {
      files.push(fullPath)
    }
  }

  return files
}

function appendDiscoveredFiles(target: string[], source: readonly string[]): void {
  // Spreading large directory listings into push() can exceed V8's argument limit.
  for (const filePath of source) {
    target.push(filePath)
  }
}

export function getCodexSessionsDirectory(): string {
  // The primary runtime uses an Orca-owned home regardless of ambient CODEX_HOME.
  return join(getOrcaManagedCodexHomePath(), 'sessions')
}

export function getCodexSessionDirectories(): string[] {
  // Include runtime, system and account homes to avoid undercounting multi-account usage.
  // Archiving moves a rollout to archived_sessions, so both roots count toward usage.
  // The primary runtime uses an Orca-owned home regardless of ambient CODEX_HOME.
  return [
    getCodexSessionsDirectory(),
    join(getOrcaManagedCodexHomePath(), 'archived_sessions'),
    join(getSystemCodexHomePath(), 'sessions'),
    join(getSystemCodexHomePath(), 'archived_sessions'),
    ...getCodexAccountHomeSessionDirectories(),
    // Homes a paired desktop's chosen Codex accounts run in on this host.
    ...listGuestCodexAccountHomes().flatMap(ownedCodexSessionDirectories)
  ].filter((dirPath, index, allDirPaths) => allDirPaths.indexOf(dirPath) === index)
}

function hasLegacyCopiedSessionBridgeMarkers(): boolean {
  return existsSync(join(getOrcaManagedCodexHomePath(), '.orca-session-copies'))
}

export async function listCodexSessionFiles(): Promise<string[]> {
  const files: string[] = []
  const archived: string[] = []
  for (const dirPath of getCodexSessionDirectories()) {
    appendDiscoveredFiles(
      basename(dirPath) === 'archived_sessions' ? archived : files,
      await walkJsonlFiles(dirPath)
    )
  }
  // Prefer live rollouts and preserve split legacy bridge histories.
  const seen = new Set(files.map((path) => parseCodexRolloutThreadId(path)?.threadId))
  for (const path of archived) {
    const id = parseCodexRolloutThreadId(path)?.threadId
    if (!id || !seen.has(id)) {
      files.push(path)
      seen.add(id)
    }
  }
  return dedupeCodexSessionFileAliases(files, hasLegacyCopiedSessionBridgeMarkers())
}

async function dedupeCodexSessionFileAliases(
  files: string[],
  hasLegacyBridgeMarkers: boolean
): Promise<string[]> {
  const excludedAliases = new Set<string>()
  if (hasLegacyBridgeMarkers) {
    for (const [index, filePath] of files.entries()) {
      const legacyCopyBridge = getLegacyCopiedCodexSessionBridgeScanPreference(filePath)
      if ((index + 1) % YIELD_EVERY_DISCOVERY_ENTRIES === 0) {
        await yieldToEventLoop()
      }
      if (!legacyCopyBridge) {
        continue
      }
      if (legacyCopyBridge.sourceSkipBytes !== null) {
        continue
      }
      excludedAliases.add(
        await getPhysicalFileAliasKey(
          legacyCopyBridge.preferManagedCopy ? legacyCopyBridge.sourcePath : filePath
        )
      )
    }
  }

  const uniquePaths = new Set(files)
  const seenAliases = new Set<string>()
  const uniqueFiles: string[] = []
  for (const [index, filePath] of [...uniquePaths].sort().entries()) {
    // Prefer a plain .jsonl over its compressed .jsonl.zst sibling in the same directory.
    if (filePath.endsWith('.jsonl.zst') && uniquePaths.has(rolloutTwinPath(filePath))) {
      continue
    }
    const aliasKey = await getCodexSessionFileAliasKey(filePath)
    if (excludedAliases.has(aliasKey)) {
      continue
    }
    if (seenAliases.has(aliasKey)) {
      continue
    }
    seenAliases.add(aliasKey)
    uniqueFiles.push(filePath)
    if ((index + 1) % YIELD_EVERY_DISCOVERY_ENTRIES === 0) {
      await yieldToEventLoop()
    }
  }
  return uniqueFiles
}

async function getCodexSessionFileAliasKey(filePath: string): Promise<string> {
  return getPhysicalFileAliasKey(filePath)
}

async function getPhysicalFileAliasKey(filePath: string): Promise<string> {
  try {
    // Windows file IDs can exceed the precision of JavaScript numbers.
    const fileStat = await stat(filePath, { bigint: true })
    if (fileStat.ino !== 0n) {
      return `${fileStat.dev}:${fileStat.ino}`
    }
  } catch {}
  return `path:${await canonicalizePath(filePath)}`
}

export function getLegacySourceSkipBytesByPath(
  files: string[],
  hasLegacyBridgeMarkers = hasLegacyCopiedSessionBridgeMarkers()
): Map<string, number> {
  const sourceSkipBytesByPath = new Map<string, number>()
  if (!hasLegacyBridgeMarkers) {
    return sourceSkipBytesByPath
  }
  for (const filePath of files) {
    const legacyCopyBridge = getLegacyCopiedCodexSessionBridgeScanPreference(filePath)
    if (!legacyCopyBridge || legacyCopyBridge.sourceSkipBytes === null) {
      continue
    }
    const existing = sourceSkipBytesByPath.get(legacyCopyBridge.sourcePath) ?? 0
    sourceSkipBytesByPath.set(
      legacyCopyBridge.sourcePath,
      Math.max(existing, legacyCopyBridge.sourceSkipBytes)
    )
  }
  return sourceSkipBytesByPath
}
