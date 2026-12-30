import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { readRuntimeMetadataAsync } from '../runtime/rpc/server/runtime-metadata'
import { createRuntimeTransportMetadata } from '../runtime/rpc/server/runtime-rpc-socket-metadata'
import {
  daemonSocketDirIsTrustedAsync,
  SHORT_DAEMON_SOCKET_DIR_PREFIX,
  shortDaemonSocketDir
} from '../daemon/endpoint/publication/daemon-socket-endpoint-path'

export async function probeTrialRuntime(profile: string, runtimeId: string): Promise<void> {
  const metadata = await readRuntimeMetadataAsync(profile)
  const { endpoint: preferred } = createRuntimeTransportMetadata(
    profile,
    process.pid,
    'darwin',
    runtimeId
  )
  const uid = process.getuid?.()
  const allowed = [preferred]
  if (uid !== undefined && !preferred.startsWith(`${SHORT_DAEMON_SOCKET_DIR_PREFIX}${uid}/`)) {
    allowed.push(join(shortDaemonSocketDir(dirname(preferred), uid), basename(preferred)))
  }
  const endpoint = metadata?.transports.find(
    (transport) => transport.kind === 'unix' && allowed.includes(transport.endpoint)
  )?.endpoint
  if (
    metadata?.pid !== process.pid ||
    metadata.runtimeId !== runtimeId ||
    !metadata.authToken ||
    !endpoint ||
    !(await daemonSocketDirIsTrustedAsync(endpoint))
  ) {
    throw new Error('Runtime identity mismatch')
  }
  const id = randomUUID()
  const socket = createConnection(endpoint)
  const deadline = setTimeout(() => socket.destroy(new Error('Trial RPC timeout')), 5000)
  try {
    socket.setEncoding('utf8')
    socket.write(
      `${JSON.stringify({
        id,
        authToken: metadata.authToken,
        method: 'status.get',
        params: { probe: true }
      })}\n`
    )
    let response = ''
    for await (const chunk of socket) {
      response += chunk
      if (response.length > 65536) {
        break
      }
      const end = response.indexOf('\n')
      if (end === -1) {
        continue
      }
      const reply = JSON.parse(response.slice(0, end))
      if (
        reply.id === id &&
        reply.ok === true &&
        reply.result?.runtimeId === runtimeId &&
        reply._meta?.runtimeId === runtimeId
      ) {
        return
      }
      break
    }
    throw new Error('Trial RPC unavailable')
  } finally {
    clearTimeout(deadline)
    socket.destroy()
  }
}
