import { net } from 'electron'
import { MAIN_RELEASE_REPO } from '#shared/updater/release-channel'
import { fetchWithElectronClientRequest } from '../../../host/electron-client-request-fetch'
import { prepareElectronUpdaterProxySession } from '../../lifecycle/electron-updater-proxy-session'
import { fetchAuthenticatedReleaseAssets } from '../../releases/updater-github-private-releases'
import { resolveReleaseApiToken } from '../../releases/updater-release-api-token'

export async function downloadAsset(
  version: string,
  name: string,
  signal: AbortSignal
): Promise<AsyncIterable<Buffer>> {
  const tag = `v${version}`
  const assets = await fetchAuthenticatedReleaseAssets(MAIN_RELEASE_REPO, tag, signal)
  const asset = typeof assets === 'string' ? null : assets.get(name)
  const token = asset ? (await resolveReleaseApiToken())?.token : null
  const api =
    asset && token
      ? `https://api.github.com/repos/${MAIN_RELEASE_REPO}/releases/assets/${asset.id}`
      : null
  const initial = api ?? `https://github.com/${MAIN_RELEASE_REPO}/releases/download/${tag}/${name}`
  const session = prepareElectronUpdaterProxySession()
  let target = new URL(initial)
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (
      target.protocol !== 'https:' ||
      target.port ||
      target.username ||
      target.password ||
      (redirects &&
        ![
          'release-assets.githubusercontent.com',
          'objects.githubusercontent.com',
          'github-releases.githubusercontent.com'
        ].includes(target.hostname))
    ) {
      throw new Error('Unsafe release redirect')
    }
    const request = new Request(target, {
      signal,
      redirect: 'manual',
      headers:
        !redirects && api && token
          ? { Authorization: `Bearer ${token}`, Accept: 'application/octet-stream' }
          : undefined
    })
    const response = await fetchWithElectronClientRequest(request, {
      request: (options) => net.request(options),
      proxySession: session,
      credentialsMode: 'omit'
    })
    if (response.status === 200 && response.body) {
      return stream(response.body)
    }
    await response.body?.cancel()
    const location = response.headers.get('location')
    if (!location || ![301, 302, 303, 307, 308].includes(response.status)) {
      throw new Error(`Nipcat update asset unavailable (${response.status}). Download manually.`)
    }
    target = new URL(location, target)
  }
  throw new Error('Too many release redirects')
}

async function* stream(body: ReadableStream<Uint8Array>): AsyncGenerator<Buffer> {
  const reader = body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        return
      }
      yield Buffer.from(value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}
