import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { nativeChatScratchFolderName } from '../../native-chat/conversation-files/native-chat-scratch-folder'
import { clearEarlierRunsOnce } from './acp-instructions-earlier-runs'

async function instructionsRoot(dataDirectory: string, sessionId: string): Promise<string> {
  const root = join(dataDirectory, 'acp-instructions')
  await clearEarlierRunsOnce(root, sessionId, (path) => rm(path, { recursive: true, force: true }))
  await mkdir(root, { recursive: true, mode: 0o700 })
  return root
}

// Replaced whole, so a running child of the same chat never reads a half-written file.
async function replaceFile(path: string, content: string): Promise<void> {
  const staged = `${path}.${randomUUID()}`
  await writeFile(staged, content, { mode: 0o600 })
  await rename(staged, path)
}

const hasFrozenFile = (path: string): Promise<boolean> =>
  lstat(path).then(
    (s) => s.isFile() && s.size > 0,
    () => false
  )

/** One file per chat; reused without overwrite on `resume` when already present on disk. */
export async function writeAcpInstructionsFile(
  dataDirectory: string,
  sessionId: string,
  text: string,
  options?: { reuseExisting?: boolean; onReused?: () => void }
): Promise<string> {
  const path = join(
    await instructionsRoot(dataDirectory, sessionId),
    `${nativeChatScratchFolderName(sessionId)}.md`
  )
  if (options?.reuseExisting && (await hasFrozenFile(path))) {
    options.onReused?.()
  } else {
    await replaceFile(path, text)
  }
  return path
}

/** One folder per chat; reused without overwrite on `resume` when already present on disk. */
export async function writeAcpInstructionsFolder(
  dataDirectory: string,
  sessionId: string,
  path: string,
  content: string,
  options?: { reuseExisting?: boolean; onReused?: () => void }
): Promise<string> {
  const dir = join(
    await instructionsRoot(dataDirectory, sessionId),
    nativeChatScratchFolderName(sessionId)
  )
  const target = join(dir, path)
  if (options?.reuseExisting && (await hasFrozenFile(target))) {
    options.onReused?.()
  } else {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await replaceFile(target, content)
  }
  return dir
}

/** Removes a tree, unlinking links and junctions rather than descending into them (#1083). */
export async function removeTreeKeepingLinkTargets(path: string): Promise<void> {
  const stats = await lstat(path).catch(() => null)
  if (!stats) {
    return
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    await unlink(path).catch(() => undefined)
    return
  }
  for (const name of await readdir(path).catch(() => [])) {
    await removeTreeKeepingLinkTargets(join(path, name))
  }
  await rmdir(path).catch(() => undefined)
}

/** A new folder per launch, so a child still running from an earlier one keeps reading its own.
 *  Folders may link into the user's files, so clearing never follows a link (#1083). */
export async function makeAcpInstructionsFolder(
  dataDirectory: string,
  sessionId: string
): Promise<string> {
  const root = join(dataDirectory, 'acp-instructions-folders')
  const name = `${nativeChatScratchFolderName(sessionId)}-${randomUUID()}`
  await clearEarlierRunsOnce(root, sessionId, removeTreeKeepingLinkTargets, name)
  const path = join(root, name)
  await mkdir(path, { recursive: true, mode: 0o700 })
  return path
}
