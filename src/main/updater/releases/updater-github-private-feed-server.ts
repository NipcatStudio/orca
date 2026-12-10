import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  fetchAuthenticatedReleaseManifestAndAssets,
  requestAssetDownloadLocation
} from './updater-github-private-assets'
import {
  fetchAuthenticatedReleaseAssets,
  githubAuthRequiredForUpdatesMessage,
  isRepoConfirmedPrivate,
  wasPrivateReleaseAuthMissing
} from './updater-github-private-releases'
import { resolveReleaseApiToken } from './updater-release-api-token'
import { ReleaseFeedPreflightError } from '../lifecycle/updater-state'
import type { UpdateCheckVariant } from '../lifecycle/updater-types'

// Local loopback GenericProvider proxy preserves Orca's tag-pinned updater semantics on private GitHub repos.

let feedServerPromise: Promise<{ baseUrl: string; close: () => Promise<void> }> | null = null

async function handleFeedRequest(
  prefix: string,
  request: IncomingMessage,
  response: ServerResponse
): Promise<void> {
  if ((request.method !== 'GET' && request.method !== 'HEAD') || !request.url) {
    response.writeHead(404).end()
    return
  }
  let pathname: string
  try {
    pathname = new URL(request.url, 'http://127.0.0.1').pathname
  } catch {
    response.writeHead(400).end()
    return
  }
  if (!pathname.startsWith(prefix)) {
    response.writeHead(404).end()
    return
  }
  const parts = pathname
    .slice(prefix.length)
    .split('/')
    .filter(Boolean)
    .map((segment) => decodeURIComponent(segment))
  if (parts.length < 4) {
    response.writeHead(404).end()
    return
  }
  const [owner, repoName, tag, ...rest] = parts
  const repo = `${owner}/${repoName}`
  const assetName = rest.join('/')
  if (!owner || !repoName || !tag || !assetName) {
    response.writeHead(404).end()
    return
  }

  if (request.method === 'GET' && assetName.endsWith('.yml')) {
    const manifest = await fetchAuthenticatedReleaseManifestAndAssets(repo, tag, assetName)
    if (manifest.kind === 'ok') {
      response.writeHead(200, {
        'Cache-Control': 'no-store',
        'Content-Type': 'application/yaml; charset=utf-8'
      })
      response.end(manifest.manifestText)
      return
    }
    response.writeHead(manifest.kind === 'not-ready' ? 404 : 502).end()
    return
  }

  const assets = await fetchAuthenticatedReleaseAssets(repo, tag)
  if (assets === 'not-found') {
    response.writeHead(404).end()
    return
  }
  if (assets === 'unavailable') {
    response.writeHead(401).end()
    return
  }
  const asset = assets.get(assetName)
  if (!asset || asset.size <= 0) {
    response.writeHead(404).end()
    return
  }
  const credential = await resolveReleaseApiToken()
  if (!credential) {
    response.writeHead(401).end()
    return
  }
  const location = await requestAssetDownloadLocation(asset.apiUrl, credential.token)
  if (location.kind === 'redirect') {
    response.writeHead(302, { 'Cache-Control': 'no-store', Location: location.url }).end()
    return
  }
  if (location.kind === 'direct') {
    response.writeHead(200, {
      'Cache-Control': 'no-store',
      'Content-Length': location.body.byteLength,
      'Content-Type': location.contentType ?? 'application/octet-stream'
    })
    response.end(request.method === 'HEAD' ? undefined : location.body)
    return
  }
  response.writeHead(location.kind === 'not-found' ? 404 : 401).end()
}

async function ensureAuthenticatedFeedServer(): Promise<{
  baseUrl: string
  close: () => Promise<void>
}> {
  if (feedServerPromise) {
    return feedServerPromise
  }
  feedServerPromise = (async () => {
    const nonce = randomBytes(24).toString('hex')
    const prefix = `/${nonce}/`
    const server: Server = createServer((req, res) => {
      void handleFeedRequest(prefix, req, res).catch(() => {
        if (!res.headersSent) {
          res.writeHead(502)
        }
        res.end()
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        server.on('error', (err) => console.warn('[updater] GitHub release feed proxy error:', err))
        resolve()
      })
    })
    server.unref()
    const address = server.address()
    if (!address || typeof address === 'string') {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      throw new Error('Could not bind local GitHub release feed proxy.')
    }
    return {
      baseUrl: `http://127.0.0.1:${address.port}${prefix}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        })
    }
  })().catch((err) => {
    feedServerPromise = null
    throw err
  })
  return feedServerPromise
}

export async function resolveReleaseFeedUrlForRepo(repo: string, tag: string): Promise<string> {
  const credential = await resolveReleaseApiToken()
  if (credential || isRepoConfirmedPrivate(repo)) {
    const server = await ensureAuthenticatedFeedServer()
    const [owner, repoName] = repo.split('/')
    return `${server.baseUrl}${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/${encodeURIComponent(tag)}`
  }
  return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`
}

export function createManifestOrAuthPreflightError(
  repo: string,
  variant: UpdateCheckVariant,
  fallbackMessage: string
): ReleaseFeedPreflightError {
  return wasPrivateReleaseAuthMissing()
    ? new ReleaseFeedPreflightError(
        'auth-required',
        variant,
        githubAuthRequiredForUpdatesMessage(repo)
      )
    : new ReleaseFeedPreflightError('manifest-unavailable', variant, fallbackMessage)
}

/** @internal */
export async function _resetPrivateReleaseFeedServer(): Promise<void> {
  if (feedServerPromise) {
    const active = await feedServerPromise.catch(() => null)
    feedServerPromise = null
    await active?.close()
  }
}
