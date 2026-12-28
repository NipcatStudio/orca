import { spawnProcess } from '@orca/process-host'
import { RuntimeClientError } from '../runtime/connection/types'
import { invalid } from './inputs'

type Consume = (chunk: Buffer) => boolean | void
type Options = { input?: Buffer; consume?: Consume }
export type Git = (args: string[], options?: Options) => Promise<string>

export function gitRunner(prefix: string[], env: NodeJS.ProcessEnv): Git {
  return (args, { input, consume } = {}) =>
    new Promise((resolve, reject) => {
      const child = spawnProcess({
        program: 'git',
        args: [...prefix, ...args],
        env,
        stdio: ['pipe', 'pipe', 'ignore']
      })
      const parts: Buffer[] = []
      let size = 0
      let stopped = false
      let failed = false
      const stop = () => {
        if (stopped) {
          return
        }
        stopped = true
        child.kill()
      }
      const fail = () => {
        failed = true
        stop()
      }
      child.on('error', fail)
      const readError = () =>
        new RuntimeClientError('invalid_argument', `Cannot read Git evidence for ${args[0]}`)
      if (!child.stdin || !child.stdout) {
        fail()
        reject(readError())
        return
      }
      const timer = setTimeout(fail, 30_000)
      child.stdout.on('error', fail)
      child.stdin.on('error', fail)
      child.stdin.end(input)
      child.stdout.on('data', (chunk: Buffer) => {
        if (stopped) {
          return
        }
        if (consume) {
          try {
            if (consume(chunk) === false) {
              stop()
            }
          } catch (error) {
            reject(error)
            fail()
          }
        } else {
          size += chunk.length
          if (size > 512 * 1024) {
            fail()
          } else {
            parts.push(chunk)
          }
        }
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (failed || (!stopped && code !== 0)) {
          reject(readError())
        } else {
          resolve(Buffer.concat(parts).toString('utf8'))
        }
      })
    })
}

// A filename may cross stdout chunks, including in the middle of a UTF-8 character.
export async function rows(git: Git, args: string[], visit: (row: string) => void) {
  const pending = Buffer.alloc(65536)
  let used = 0
  await git(args, {
    consume(chunk) {
      let offset = 0
      while (offset < chunk.length) {
        const nul = chunk.indexOf(0, offset)
        const end = nul === -1 ? chunk.length : nul
        if (used + end - offset > pending.length) {
          invalid('Oversize Git record')
        }
        used += chunk.copy(pending, used, offset, end)
        if (nul === -1) {
          break
        }
        visit(pending.toString('utf8', 0, used))
        offset = nul + 1
        used = 0
      }
    }
  })
  if (used) {
    invalid('Incomplete Git record')
  }
}

export async function sample(git: Git, args: string[], limit: number, first = 1, last = Infinity) {
  const buffer = Buffer.alloc(limit)
  let bytes = 0
  let line = 1
  await git(args, {
    consume(chunk) {
      let offset = 0
      while (offset < chunk.length) {
        const nl = last === Infinity ? -1 : chunk.indexOf(10, offset)
        const end = nl === -1 ? chunk.length : nl + 1
        if (line >= first) {
          if (bytes < limit) {
            chunk.copy(buffer, bytes, offset, end)
          }
          // Keep counting discarded bytes so totalBytes describes the complete selection.
          bytes += end - offset
        }
        if (nl !== -1 && ++line > last) {
          return false
        }
        offset = end
      }
      return true
    }
  })
  return { text: buffer.toString('utf8', 0, Math.min(bytes, limit)), bytes }
}
