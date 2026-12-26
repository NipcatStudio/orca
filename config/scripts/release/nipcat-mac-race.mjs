import { createHash } from 'node:crypto'
import { appendFileSync, createReadStream, lstatSync, openAsBlob, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import {
  buildNotes,
  history,
  macManifestAsset,
  macReady,
  validateUpload
} from './nipcat-release-notes.mjs'

const source = 'NipcatStudio/orca'
const workflow = 'nipcat-macos-backfill.yml'
const active = ['queued', 'waiting', 'in_progress']
const notice = (message) => console.log(`::notice::${message}`)

function api(repo, token, request = fetch) {
  return async (path, method = 'GET', data) => {
    const upload = data instanceof Blob
    const headers = { Accept: 'application/vnd.github+json' }
    if (token) {
      headers.Authorization = `Bearer ${token}`
    }
    if (upload) {
      headers['Content-Type'] = 'application/octet-stream'
      headers['Content-Length'] = String(data.size)
    } else if (data) {
      headers['Content-Type'] = 'application/json'
    }
    const host = upload ? 'uploads' : 'api'
    const response = await request(`https://${host}.github.com/repos/${repo}/${path}`, {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(upload ? 600000 : 30000),
      body: upload ? data : JSON.stringify(data)
    })
    if (!response.ok) {
      const error = new Error(`GitHub ${method} ${path} failed (HTTP ${response.status})`)
      error.status = response.status
      if (response.status === 422) {
        error.conflict = (await response.json()).errors?.some((e) => e.code === 'already_exists')
      }
      throw error
    }
    if (response.status !== 204 && response.status !== 202) {
      return response.json()
    }
  }
}

const valid = (asset) => asset.state === 'uploaded' && asset.size > 0
const stale = (asset) => !valid(asset) && Date.parse(asset.updated_at) < Date.now() - 15 * 60000

export async function readRelease(client, tag, options = {}) {
  macReady([], tag, options)
  const release = await client(`releases/tags/${tag}`)
  if (release.draft !== false || release.tag_name !== tag) {
    throw new Error('Expected a published release')
  }
  const files = release.assets.filter(valid).map((asset) => asset.name)
  return { ...release, files, ready: macReady(files, tag, options) }
}

async function digest(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk)
  }
  return `sha256:${hash.digest('hex')}`
}

export async function publish({
  tag,
  token,
  directory = 'release-assets',
  request,
  pause = sleep,
  requireManifest = false
}) {
  const client = api(source, token, request)
  const names = readdirSync(directory).sort()
  const expectManifest = Boolean(requireManifest) || names.includes(macManifestAsset)
  const manifestOptions = { requireManifest: expectManifest }
  validateUpload(names, tag, 'macos', manifestOptions)
  const files = names.map((name) => {
    const path = join(directory, name)
    const stat = lstatSync(path)
    if (!stat.isFile() || !stat.size) {
      throw new Error('Expected regular, nonempty assets')
    }
    return { name, path }
  })
  const release = await readRelease(client, tag, manifestOptions)
  if (release.ready) {
    return false
  }

  // Never fill a competing build's partial set or delete its active upload.
  async function waitForWinner() {
    for (let i = 0; i <= 30; i++) {
      if (i) {
        await pause(10000)
      }
      if ((await readRelease(client, tag, manifestOptions)).ready) {
        return false
      }
    }
    throw new Error(
      'Conflicting or incomplete macOS assets. Check the existing build before retrying.'
    )
  }
  const missing = []
  for (const file of files) {
    const asset = release.assets.find((a) => a.name === file.name)
    if (asset && valid(asset)) {
      if (asset.digest !== (await digest(file.path))) {
        return waitForWinner()
      }
    } else {
      if (asset && !stale(asset)) {
        return waitForWinner()
      }
      missing.push({ ...file, asset })
    }
  }

  // Compete for the same missing name first and publish the updater manifest last.
  missing.sort((a, b) => Number(a.name === 'latest-mac.yml') - Number(b.name === 'latest-mac.yml'))
  for (const { name, path, asset } of missing) {
    if (asset) {
      const current = (await readRelease(client, tag, manifestOptions)).assets.find(
        (a) => a.name === name
      )
      if (!current || current.id !== asset.id || !stale(current)) {
        return waitForWinner()
      }
      try {
        await client(`releases/assets/${asset.id}`, 'DELETE')
      } catch (error) {
        if (error.status === 404) {
          return waitForWinner()
        }
        throw error
      }
    }
    const blob = await openAsBlob(path)
    try {
      await client(`releases/${release.id}/assets?name=${encodeURIComponent(name)}`, 'POST', blob)
    } catch (error) {
      if (error.conflict) {
        return waitForWinner()
      }
      throw error
    }
  }
  const final = await readRelease(client, tag, manifestOptions)
  if (!final.ready || final.id !== release.id) {
    throw new Error('Incomplete or changed release')
  }
  const body = buildNotes({
    existing: final.body ?? '',
    files: final.files,
    tag,
    previous: () => ({ tag: tag.split('-')[0] }),
    subjects: (prev) => history(prev, tag, tag),
    requireManifest: expectManifest
  })
  await client(`releases/${release.id}`, 'PATCH', { body })
  return true
}

function matches(run, tag, isPublic) {
  const title = run.display_title || run.name
  const exact = isPublic ? `Nipcat macOS Backfill ${tag}` : `Private macOS Build ${tag}`
  return title === exact || (isPublic && title?.startsWith(`${exact} #`))
}

async function runs(client, tag, isPublic, status) {
  const file = isPublic ? workflow : 'build-macos.yml'
  const result = []
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ per_page: 100, page })
    if (status) {
      params.set('status', status)
    }
    const { workflow_runs: list } = await client(`actions/workflows/${file}/runs?${params}`)
    result.push(...list.filter((run) => matches(run, tag, isPublic)))
    if (list.length < 100 || (!status && result.length)) {
      return result
    }
  }
}

const builderValid = (repo) =>
  /^[\w-]+\/[\w-][\w.-]*$/.test(repo ?? '') && repo.toLowerCase() !== source.toLowerCase()

export async function cancelPeer({ tag, builderRepo, isPublic, token, request }) {
  if (!token || (!isPublic && !builderValid(builderRepo))) {
    notice('Peer cancellation is disabled. Configure a repository-scoped Actions write token.')
    return
  }
  const client = api(isPublic ? source : builderRepo, token, request)
  try {
    const ids = new Set()
    for (const status of active) {
      for (const run of await runs(client, tag, isPublic, status)) {
        if (active.includes(run.status)) {
          ids.add(run.id)
        }
      }
    }
    for (const id of ids) {
      try {
        await client(`actions/runs/${id}/cancel`, 'POST')
      } catch (error) {
        notice(
          `Could not cancel peer run ${id} (HTTP ${error.status ?? 'unavailable'}). Check Actions write access.`
        )
      }
    }
  } catch (error) {
    notice(`Cannot list peer runs (HTTP ${error.status ?? 'unavailable'}). Check Actions access.`)
  }
}

export function lostQueue(job) {
  return (
    job?.conclusion === 'cancelled' &&
    !job.runner_name &&
    !job.steps?.length &&
    Date.parse(job.completed_at) - Date.parse(job.created_at) >= 15 * 60000 - 5000
  )
}

async function privateState({ builderRepo, builderToken, request, tag }) {
  if (!builderValid(builderRepo) || !builderToken) {
    return 'unknown'
  }
  const client = api(builderRepo, builderToken, request)
  let fallback = 'unknown'
  try {
    const [latest] = await runs(client, tag, false)
    if (!latest) {
      return 'missing'
    }
    if (latest.status === 'completed') {
      return latest.conclusion
    }
    if (latest.status === 'in_progress') {
      fallback = 'in_progress'
      // Hosted preflight can finish while the actual Mac is still queued.
      const { jobs } = await client(`actions/runs/${latest.id}/jobs`)
      if (jobs.some((job) => job.name === 'build' && job.status === 'queued')) {
        return 'queued'
      }
    }
    return latest.status
  } catch {
    notice('Private status unavailable. Check Actions read access.')
    return fallback
  }
}

export async function reconcile(options) {
  const {
    tag,
    attempt,
    skip,
    route,
    result,
    runId,
    runAttempt,
    requestId,
    token,
    request,
    pause = sleep
  } = options
  if (
    skip ||
    !['race', 'cloud'].includes(route) ||
    !['cancelled', 'abandoned'].includes(result) ||
    ![1, 2].includes(attempt)
  ) {
    return
  }
  const manifestOptions = { requireManifest: Boolean(options.requireManifest) }
  const client = api(source, token, request)
  const path = `actions/runs/${runId}`
  if ((await readRelease(client, tag, manifestOptions)).ready) {
    return
  }
  const { jobs } = await client(`${path}/attempts/${runAttempt}/jobs`)
  if (!lostQueue(jobs.find((job) => job.name === 'build-macos'))) {
    return
  }
  for (const delay of [0, 45000]) {
    if (delay) {
      await pause(delay)
      if ((await readRelease(client, tag, manifestOptions)).ready) {
        return
      }
    }
    const run = await client(path)
    if (run.status !== 'in_progress' || run.conclusion) {
      return
    }
    const state = await privateState(options)
    if (['in_progress', 'success'].includes(state)) {
      return
    }
    if (!delay) {
      continue
    }
    await client(`actions/workflows/${workflow}/dispatches`, 'POST', {
      ref: 'main',
      inputs: {
        tag,
        request_id: requestId,
        cloud_attempt: String(attempt + 1),
        skip_private_dispatch: 'true'
      }
    })
    const backup = ['queued', 'waiting'].includes(state)
      ? '，同时私有构建仍在 24h 队列兜底'
      : '，未确认私有构建排队'
    return `已自动补派云端第 ${attempt + 1} 轮${backup}`
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  const tag = env.TAG
  const token = env.GH_TOKEN
  const builderRepo = env.NIPCAT_MAC_BUILDER_REPO
  const mode = process.argv[2]
  const requireManifest =
    Boolean(env.NIPCAT_UPDATE_SIGNING_PRIVATE_KEY) || env.NIPCAT_MAC_REQUIRE_MANIFEST === 'true'
  const output = (key, value) => appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`)
  if (mode === '--check' || mode === '--preflight') {
    const check = mode === '--check'
    let ready = false
    try {
      ready = (await readRelease(api(source, token), tag, { requireManifest })).ready
    } catch (error) {
      if (!check || token || ![403, 404, 429].includes(error.status)) {
        throw error
      }
      if (error.status !== 404) {
        console.warn(
          `::warning::Anonymous GitHub API check returned HTTP ${error.status} (possible rate limit). ` +
            'Continuing packaging. Authenticated preflight and upload checks guard against duplicate releases.'
        )
      }
    }
    output(check ? 'already_ready' : 'skip', ready)
    if (ready) {
      appendFileSync(env.GITHUB_STEP_SUMMARY, 'All required macOS assets are already available.\n')
    }
  } else if (mode === '--publish') {
    output('published', await publish({ tag, token, requireManifest }))
  } else if (mode === '--cancel-public' || mode === '--cancel-private') {
    await cancelPeer({ tag, token, builderRepo, isPublic: mode === '--cancel-public' })
  } else if (mode === '--reconcile') {
    const summary = await reconcile({
      tag,
      token,
      builderRepo,
      builderToken: env.NIPCAT_MAC_BUILDER_TOKEN,
      skip: env.SKIP === 'true',
      route: env.ROUTE,
      result: env.BUILD_RESULT,
      attempt: Number(env.CLOUD_ATTEMPT),
      requestId: env.REQUEST_ID,
      runId: env.GITHUB_RUN_ID,
      runAttempt: env.GITHUB_RUN_ATTEMPT,
      requireManifest
    })
    if (summary) {
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`)
    }
  } else {
    throw new Error('Unknown macOS race command')
  }
}
