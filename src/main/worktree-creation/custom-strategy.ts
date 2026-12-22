import { spawnProcess } from '@orca/process-host'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { DEFAULT_CREATOR_TIMEOUT_MS } from '../../shared/worktree-creator-config'
import type { CustomWorktreeCreatorConfig } from '../../shared/worktree-creator-config'
import { terminateWindowsProcessTree } from '../pty/process-retirement/windows-process-tree-kill'
import { parseCreatorResult } from './custom-protocol'
import type {
  CreationReceipt,
  WorktreeCreationPlan,
  WorktreeCreationStrategy,
  WorktreeCreatorRequest
} from './types'

const OUTPUT_LIMIT = 1024 * 1024

export class CustomWorktreeCreationStrategy implements WorktreeCreationStrategy {
  constructor(private readonly config: CustomWorktreeCreatorConfig) {}

  async create(
    plan: WorktreeCreationPlan,
    context: Parameters<WorktreeCreationStrategy['create']>[1]
  ): Promise<CreationReceipt> {
    if (plan.dryRun && !this.config.supportsDryRun) {
      throw new Error('Creator does not support dry-run')
    }
    context.signal?.throwIfAborted()
    await mkdir(context.requestDirectory, { recursive: true, mode: 0o700 })
    const requestFile = join(context.requestDirectory, `${plan.operationId}.request.json`)
    const { sources: _sources, strategy: _strategy, ...input } = plan
    const request: WorktreeCreatorRequest = { protocolVersion: 1, ...input }
    const json = JSON.stringify(request)
    await writeFile(requestFile, json, { flag: 'wx', mode: 0o600 })
    try {
      return await this.run(plan, context, requestFile, json)
    } finally {
      await unlink(requestFile).catch(() => undefined)
    }
  }

  private run(
    plan: WorktreeCreationPlan,
    context: Parameters<WorktreeCreationStrategy['create']>[1],
    requestFile: string,
    json: string
  ): Promise<CreationReceipt> {
    const command = this.config.command.map((arg) => arg.replaceAll('{requestFile}', requestFile))
    return new Promise((resolve, reject) => {
      let failure: Error | undefined
      let result: CreationReceipt | undefined
      let buffered = ''
      let stderr = ''
      let lastProgress = 0
      let killing: Promise<void> | undefined
      let cleanupDeadline: ReturnType<typeof setTimeout> | undefined
      const decoder = new StringDecoder('utf8')
      const child = spawnProcess({
        program: command[0],
        args: command.slice(1),
        cwd: plan.sourcePath,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...this.config.env,
          ORCA_WORKTREE_CREATOR_REQUEST_FILE: requestFile,
          ORCA_ROOT_PATH: plan.sourcePath,
          ORCA_WORKTREE_PATH: plan.targetPath,
          ORCA_WORKTREE_BRANCH: plan.branch,
          ORCA_WORKTREE_BASE_REF: plan.baseRef,
          ORCA_WORKTREE_BASE_OID: plan.baseOid,
          ORCA_WORKTREE_OPERATION_ID: plan.operationId,
          ORCA_WORKTREE_DRY_RUN: plan.dryRun ? '1' : '0'
        }
      })
      const stop = (error: Error): void => {
        if (failure) {
          return
        }
        failure = error
        cleanupDeadline = setTimeout(() => {
          child.stdout.destroy()
          child.stderr.destroy()
          child.stdin.destroy()
          clearTimeout(total)
          clearTimeout(idle)
          context.signal?.removeEventListener('abort', abort)
          reject(
            new Error(
              `${error.message}; process exit was not confirmed, inspect residual resources`
            )
          )
        }, 6_000)
        killing = (async () => {
          if (child.pid) {
            if (process.platform === 'win32') {
              await terminateWindowsProcessTree(child.pid)
            } else {
              try {
                process.kill(-child.pid, 'SIGKILL')
              } catch {
                /* Process already exited. */
              }
            }
          }
          child.kill('SIGKILL')
        })().catch(() => {
          child.kill('SIGKILL')
        })
      }
      const idleMs = this.config.idleTimeoutMs ?? 120_000
      let idle = setTimeout(() => stop(new Error('Creator idle timeout')), idleMs)
      const total = setTimeout(
        () => stop(new Error('Creator total timeout')),
        this.config.timeoutMs ?? DEFAULT_CREATOR_TIMEOUT_MS
      )
      const abort = (): void => stop(new Error('Creator canceled'))
      context.signal?.addEventListener('abort', abort, { once: true })
      if (context.signal?.aborted) {
        abort()
      }
      const line = (text: string): void => {
        if (!text.trim() || failure) {
          return
        }
        try {
          const event: Record<string, unknown> = JSON.parse(text)
          if (!event || typeof event !== 'object' || Array.isArray(event)) {
            throw new Error('Invalid creator protocol')
          }
          if (event.type === 'result') {
            if (result) {
              throw new Error('Duplicate creator result')
            }
            result = parseCreatorResult(event)
          } else if (event.type === 'progress') {
            if (typeof event.stage !== 'string' || !event.stage || event.stage.length > 128) {
              throw new Error('Invalid creator progress')
            }
            clearTimeout(idle)
            idle = setTimeout(() => stop(new Error('Creator idle timeout')), idleMs)
            if (Date.now() - lastProgress >= 100) {
              lastProgress = Date.now()
              context.onProgress?.({
                operationId: plan.operationId,
                stage: event.stage,
                ...(typeof event.message === 'string'
                  ? { message: event.message.slice(0, 2048) }
                  : {}),
                ...(typeof event.files === 'number' &&
                Number.isSafeInteger(event.files) &&
                event.files >= 0
                  ? { files: event.files }
                  : {}),
                ...(typeof event.bytes === 'number' &&
                Number.isSafeInteger(event.bytes) &&
                event.bytes >= 0
                  ? { bytes: event.bytes }
                  : {})
              })
            }
          } else if (event.type === 'error') {
            throw new Error(`Creator error: ${String(event.message).slice(0, 2048)}`)
          } else {
            throw new Error('Unknown creator protocol event')
          }
        } catch (error) {
          stop(error instanceof Error ? error : new Error(String(error)))
        }
      }
      child.stdout.on('data', (chunk: Buffer) => {
        if (failure) {
          return
        }
        buffered += decoder.write(chunk)
        if (Buffer.byteLength(buffered) > OUTPUT_LIMIT) {
          stop(new Error('Creator stdout limit exceeded'))
          return
        }
        let newline: number
        while ((newline = buffered.indexOf('\n')) >= 0) {
          line(buffered.slice(0, newline))
          buffered = buffered.slice(newline + 1)
        }
      })
      child.stderr.on('data', (chunk: Buffer) => {
        if (failure) {
          return
        }
        stderr += chunk.toString('utf8')
        if (Buffer.byteLength(stderr) > OUTPUT_LIMIT) {
          stderr = stderr.slice(0, 4096)
          stop(new Error('Creator stderr limit exceeded'))
        }
      })
      child.stdin.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') {
          stop(error)
        }
      })
      child.stdin.end(`${json}\n`, 'utf8')
      child.on('error', (error) => {
        failure ??= error
      })
      child.on('close', (code) => {
        buffered += decoder.end()
        if (buffered.trim()) {
          line(buffered)
        }
        clearTimeout(total)
        clearTimeout(idle)
        clearTimeout(cleanupDeadline)
        context.signal?.removeEventListener('abort', abort)
        void (killing ?? Promise.resolve()).then(() => {
          if (failure) {
            reject(failure)
          } else if (code !== 0) {
            reject(new Error(`Creator exited ${code}: ${stderr.slice(0, 4096)}`))
          } else if (!result) {
            reject(new Error('Creator exited without a result'))
          } else {
            resolve(result)
          }
        }, reject)
      })
    })
  }
}
