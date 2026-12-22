import { spawnProcess } from '@orca/process-host'
import { access, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { WorktreeCreatorError } from './creator-selection'

export type RefsVolumeProbe = {
  sameVolume: boolean
  isRefs: boolean
  supportsBlockCloning: boolean
  sourceVolumeGuid: string
  targetVolumeGuid: string
  fileSystemName: string
  clusterSizeBytes: number
  freeBytes: number
  reason?: string
}

export type ExtentEvidence = {
  sourcePath: string
  targetPath: string
  sourceFileId: string
  targetFileId: string
  sharedBytes: number
  alignedBytes: number
}
export type CloneResult = {
  completedFiles: number
  logicalBytes: number
  clonedBytes: number
  extentSamples: ExtentEvidence[]
}

export async function refsCowHelperPath(): Promise<string> {
  const executable = 'orca-refs-cow-helper.exe'
  const candidates = [
    process.resourcesPath && join(process.resourcesPath, 'bin', executable),
    resolve(__dirname, '../../native/windows-refs-cow-helper/.build', executable),
    resolve(__dirname, '../../../native/windows-refs-cow-helper/.build', executable),
    resolve(__dirname, '../../../../native/windows-refs-cow-helper/.build', executable)
  ]
  for (const candidate of candidates) {
    if (!candidate) {
      continue
    }
    try {
      await access(candidate)
      return candidate
    } catch {
      continue
    }
  }
  throw new WorktreeCreatorError(
    'creator_unavailable',
    'Build the Windows ReFS CoW helper before using this strategy'
  )
}

export async function runRefsHelper<T>(
  mode: 'probe' | 'clone' | 'inspect',
  request: Record<string, unknown>,
  options: {
    signal?: AbortSignal
    onProgress?: (event: Record<string, unknown>) => void
    timeoutMs?: number
  } = {}
): Promise<T> {
  options.signal?.throwIfAborted()
  if (process.platform !== 'win32') {
    throw new WorktreeCreatorError('creator_host_unsupported', 'ReFS CoW requires native Windows')
  }
  const executable = await refsCowHelperPath()
  options.signal?.throwIfAborted()
  const directory = await mkdtemp(join(tmpdir(), 'orca-refs-request-'))
  try {
    const requestFile = join(directory, 'request.json')
    await writeFile(requestFile, JSON.stringify(request), { flag: 'wx', mode: 0o600 })
    return await new Promise<T>((resolve, reject) => {
      const child = spawnProcess({
        program: executable,
        args: [`--${mode}`, requestFile],
        stdio: ['pipe', 'pipe', 'pipe']
      })
      let result: T | undefined
      let failure: Error | undefined
      let stderr = ''
      let received = 0
      const stop = (error: Error) => {
        failure ??= error
        child.kill()
      }
      const aborted = () =>
        stop(new WorktreeCreatorError('creator_cancelled', 'ReFS helper cancelled'))
      const timer = setTimeout(
        () => stop(new WorktreeCreatorError('creator_timeout', 'ReFS helper timed out')),
        options.timeoutMs ?? 2 * 60 * 60_000
      )
      options.signal?.addEventListener('abort', aborted, { once: true })
      if (options.signal?.aborted) {
        aborted()
      }
      child.stderr.setEncoding('utf8').on('data', (text: string) => {
        stderr = (stderr + text).slice(-8192)
      })
      // Bound unterminated output before readline allocates an unbounded line.
      child.stdout.on('data', (chunk: Buffer) => {
        received += chunk.length
        if (received > 1024 * 1024) {
          stop(new Error('ReFS helper output exceeds protocol limit'))
        }
      })
      const lines = createInterface({ input: child.stdout })
      lines.on('line', (line) => {
        received = 0
        try {
          const event = JSON.parse(line.replace(/^\uFEFF/, ''))
          if (event.protocolVersion !== 1) {
            throw new Error('Invalid ReFS helper protocol')
          }
          if (event.type === 'progress') {
            options.onProgress?.(event)
          } else if (event.type === 'result' && result === undefined) {
            result = event.result
          } else if (event.type === 'error') {
            stop(
              new WorktreeCreatorError(event.code, event.message, { win32Error: event.win32Error })
            )
          } else {
            throw new Error('Invalid ReFS helper message')
          }
        } catch (error) {
          stop(error instanceof Error ? error : new Error(String(error)))
        }
      })
      child.on('error', (error) => {
        failure ??= error
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', aborted)
        lines.close()
        if (failure) {
          reject(failure)
        } else if (code !== 0 || result === undefined) {
          reject(new Error(`ReFS helper failed (${code}): ${stderr}`))
        } else {
          resolve(result)
        }
      })
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function probeRefsVolume(
  sourcePath: string,
  targetPath: string,
  signal?: AbortSignal
): Promise<RefsVolumeProbe> {
  const probe = await runRefsHelper<RefsVolumeProbe>(
    'probe',
    { sourcePath, targetPath },
    { signal, timeoutMs: 30_000 }
  )
  if (
    !Number.isSafeInteger(probe.clusterSizeBytes) ||
    probe.clusterSizeBytes <= 0 ||
    typeof probe.sameVolume !== 'boolean' ||
    typeof probe.isRefs !== 'boolean' ||
    typeof probe.supportsBlockCloning !== 'boolean'
  ) {
    throw new Error('Invalid ReFS volume probe')
  }
  return probe
}

export function requireRefsVolume(probe: RefsVolumeProbe): void {
  if (!probe.sameVolume || !probe.isRefs || !probe.supportsBlockCloning) {
    throw new WorktreeCreatorError(
      'creator_refs_unsupported',
      `ReFS CoW unavailable: ${probe.reason ?? 'volume does not support block cloning'}`,
      probe
    )
  }
}
