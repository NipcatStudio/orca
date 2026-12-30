import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { readRuntimeMetadata } from '../runtime/rpc/server/runtime-metadata'
import { createRuntimeTransportMetadata } from '../runtime/rpc/server/runtime-rpc-socket-metadata'
import { daemonSocketDirIsTrusted } from '../daemon/endpoint/publication/daemon-socket-endpoint-path'

export async function probeTrialRuntime(profile: string, runtimeId: string): Promise<void> {
  const metadata = readRuntimeMetadata(profile)
  const { endpoint } = createRuntimeTransportMetadata(profile, process.pid, 'darwin', runtimeId)
  if (
    metadata?.pid !== process.pid ||
    metadata.runtimeId !== runtimeId ||
    !metadata.authToken ||
    !daemonSocketDirIsTrusted(endpoint) ||
    !metadata.transports.some(
      (transport) => transport.kind === 'unix' && transport.endpoint === endpoint
    )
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
