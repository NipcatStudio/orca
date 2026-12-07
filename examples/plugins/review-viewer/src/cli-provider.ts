import { spawn, type ChildProcess } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { asJsonRecord, normalizeWebPlayUrl, parseCommitBadges } from './badge-parsing'
import { defaultExecFileRunner, type ExecFileRunner } from './cli-adapters'
import { isPathContainedInRoot } from './manifest-trust'
import type { ReviewActionFeedback, ReviewBuildEntry } from './protocol'

export type SpawnProcessLike = Pick<ChildProcess, 'pid' | 'killed' | 'kill' | 'once' | 'unref'>

export type SpawnRunner = (
  command: string,
  args: readonly string[],
  options: { cwd: string }
) => SpawnProcessLike

export type TrackedProcessRecord = {
  buildId: string
  pid: number
  startedAt: number
  kill: () => void
}

const EXCLUDED_BINARY_NAMES = new Set([
  'zenserver.exe',
  'zenserver',
  'crashreportclient.exe',
  'unrealcrashmonitor.exe',
  'ueprereqsetup_x64.exe',
  'unrealversionselector.exe'
])

const LAUNCHABLE_EXTENSIONS = new Set(['.exe', '.app', '.sh', '.bin'])

export class TrackedProcessRegistry {
  private readonly records = new Map<string, TrackedProcessRecord>()

  register(buildId: string, pid: number, kill: () => void): void {
    this.records.set(buildId, { buildId, pid, startedAt: Date.now(), kill })
  }

  has(buildId: string): boolean {
    return this.records.has(buildId)
  }

  count(): number {
    return this.records.size
  }

  trackedBuildIds(): string[] {
    return [...this.records.keys()]
  }

  stop(buildId?: string): string[] {
    const targets =
      buildId === undefined
        ? [...this.records.entries()]
        : this.records.has(buildId)
          ? [[buildId, this.records.get(buildId)!] as const]
          : []
    const stopped: string[] = []
    for (const [id, record] of targets) {
      this.records.delete(id)
      stopped.push(id)
      try {
        record.kill()
      } catch {
        // Ignore already-exited processes.
      }
    }
    return stopped
  }
}

export function defaultSpawnRunner(
  command: string,
  args: readonly string[],
  options: { cwd: string }
): SpawnProcessLike {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    shell: false,
    windowsHide: true,
    detached: true,
    stdio: 'ignore'
  })
  child.unref()
  return child
}

async function readBuildMetadata(dir: string): Promise<Record<string, unknown> | null> {
  for (const name of ['build-meta.json', 'review-build.json', 'last_build_stamp.json']) {
    try {
      const rec = asJsonRecord(JSON.parse(await readFile(join(dir, name), 'utf8')))
      if (rec) {
        return rec
      }
    } catch {
      // Ignore missing or unreadable metadata files.
    }
  }
  return null
}

export async function discoverLocalBuilds(
  buildsDirs: readonly string[],
  defaultProject: string,
  tracker: TrackedProcessRegistry
): Promise<ReviewBuildEntry[]> {
  const builds: ReviewBuildEntry[] = []
  const seenBinaries = new Set<string>()

  const scanDir = async (dir: string, depth: number): Promise<void> => {
    if (depth > 3 || builds.length >= 200) {
      return
    }
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    const meta = await readBuildMetadata(dir)
    for (const entry of entries) {
      if (builds.length >= 200) {
        break
      }
      const fullPath = join(dir, entry.name)
      const lowerName = entry.name.toLowerCase()
      const ext = extname(lowerName)
      const isAppBundle = entry.isDirectory() && ext === '.app'
      if (entry.isDirectory() && !isAppBundle) {
        await scanDir(fullPath, depth + 1)
        continue
      }
      if ((!entry.isFile() && !isAppBundle) || !LAUNCHABLE_EXTENSIONS.has(ext)) {
        continue
      }
      if (EXCLUDED_BINARY_NAMES.has(lowerName) || seenBinaries.has(fullPath)) {
        continue
      }
      seenBinaries.add(fullPath)
      const info = await stat(fullPath).catch(() => null)
      const updatedAt =
        typeof meta?.updatedAt === 'number' ? meta.updatedAt : (info?.mtimeMs ?? Date.now())
      const buildId = `cli:${fullPath}`
      const badges = parseCommitBadges(meta?.badges)
      const webPlayUrl = normalizeWebPlayUrl(
        meta?.webPlayUrl ?? meta?.web_play_url ?? meta?.previewUrl ?? meta?.preview_url
      )
      const commit =
        typeof meta?.commit === 'string'
          ? meta.commit
          : typeof meta?.head_commit === 'string'
            ? meta.head_commit
            : undefined
      builds.push({
        id: buildId,
        appName:
          typeof meta?.appName === 'string'
            ? meta.appName
            : basename(entry.name, ext) || basename(dir),
        projectId:
          typeof meta?.project === 'string'
            ? meta.project
            : typeof meta?.project_id === 'string'
              ? meta.project_id
              : defaultProject || basename(dir),
        buildNumber:
          typeof meta?.buildNumber === 'string'
            ? meta.buildNumber
            : typeof meta?.build === 'string'
              ? meta.build
              : 'local',
        version: typeof meta?.version === 'string' ? meta.version : 'local',
        ...(commit ? { commit } : {}),
        ...(typeof meta?.branch === 'string' ? { branch: meta.branch } : {}),
        ...(typeof meta?.safeCommit === 'string' ? { safeCommit: meta.safeCommit } : {}),
        ...(badges ? { badges } : {}),
        updatedAt,
        binaryPath: fullPath,
        folderPath: dirname(fullPath),
        ...(webPlayUrl ? { webPlayUrl } : {}),
        provider: 'cli',
        running: tracker.has(buildId),
        trackedByViewer: tracker.has(buildId)
      })
    }
  }

  for (const root of buildsDirs) {
    if (root.trim()) {
      await scanDir(root, 0)
    }
  }
  return builds
}

export async function isBinaryInsideAllowedDirs(
  binaryPath: string,
  allowedDirs: readonly string[]
): Promise<string | null> {
  for (const dir of allowedDirs) {
    const contained = await isPathContainedInRoot(dir, binaryPath)
    if (contained) {
      return contained
    }
  }
  return null
}

export async function launchLocalBuild(
  build: ReviewBuildEntry,
  allowedDirs: readonly string[],
  tracker: TrackedProcessRegistry,
  spawnRunner: SpawnRunner = defaultSpawnRunner
): Promise<ReviewActionFeedback> {
  if (!build.binaryPath) {
    return {
      ok: false,
      status: 'error',
      code: 'INVALID_TARGET',
      message: 'Selected build has no local binary path.',
      timestamp: Date.now(),
      buildId: build.id
    }
  }
  const contained = await isBinaryInsideAllowedDirs(build.binaryPath, allowedDirs)
  if (!contained) {
    return {
      ok: false,
      status: 'blocked',
      code: 'INVALID_TARGET',
      message: 'Refused to launch binary outside configured build directories.',
      timestamp: Date.now(),
      buildId: build.id
    }
  }
  const child =
    process.platform === 'darwin' && contained.endsWith('.app')
      ? spawnRunner('open', ['-W', contained], { cwd: dirname(contained) })
      : spawnRunner(contained, [], { cwd: dirname(contained) })
  const pid = typeof child.pid === 'number' ? child.pid : 0
  if (pid > 0) {
    tracker.register(build.id, pid, () => {
      try {
        process.kill(pid)
      } catch {
        child.kill()
      }
    })
    child.once('exit', () => {
      tracker.stop(build.id)
    })
  }
  return {
    ok: true,
    status: 'running',
    message: `Launched ${build.appName} (${build.buildNumber}).`,
    timestamp: Date.now(),
    buildId: build.id
  }
}

export async function openBuildFolder(
  folderPath: string,
  allowedRoots: readonly string[],
  runner: ExecFileRunner = defaultExecFileRunner
): Promise<ReviewActionFeedback> {
  const contained = await isBinaryInsideAllowedDirs(folderPath, allowedRoots)
  if (!contained) {
    return {
      ok: false,
      status: 'blocked',
      code: 'INVALID_TARGET',
      message: 'Refused to open folder outside configured workspace or build roots.',
      timestamp: Date.now()
    }
  }
  const program =
    process.platform === 'win32'
      ? 'explorer.exe'
      : process.platform === 'darwin'
        ? 'open'
        : 'xdg-open'
  const res = await runner(program, [contained], { cwd: contained, timeoutMs: 10_000 })
  const ok = res.code === 0 || process.platform === 'win32'
  return {
    ok,
    status: ok ? 'ok' : 'error',
    message: ok ? `Opened folder ${contained}.` : res.stderr.trim() || 'Failed to open folder.',
    timestamp: Date.now()
  }
}
