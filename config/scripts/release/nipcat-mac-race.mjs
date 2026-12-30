import { appendFileSync, lstatSync, openAsBlob, readdirSync, readFileSync } from 'node:fs'
import { digest, macPolicy, verifyMacAssets } from './nipcat-mac-policy.mjs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import {
  buildNotes,
  history,
  macAssets,
  macReady,
  validateUpload
} from './nipcat-release-notes.mjs'

const source = 'NipcatStudio/orca'
const workflow = 'nipcat-macos-backfill.yml'
const active = ['queued', 'waiting', 'in_progress']
const notice = (message) => console.log(`::notice::${message}`)

function api(repo, token, request = fetch) {
  return async (path, method = 'GET', data, assetSize) => {
    const upload = data instanceof Blob
    const headers = {
      Accept: assetSize ? 'application/octet-stream' : 'application/vnd.github+json'
    }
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
    const signal = AbortSignal.timeout(upload ? 600000 : 30000)
    let response = await request(`https://${host}.github.com/repos/${repo}/${path}`, {
      method,
      headers,
      redirect: assetSize ? 'manual' : 'error',
      signal,
      body: upload ? data : JSON.stringify(data)
    })
    if (assetSize && response.status === 302) {
      const location = new URL(response.headers.get('location'))
      if (location.protocol !== 'https:' || !location.hostname.endsWith('.githubusercontent.com')) {
        throw new Error('Unexpected release redirect')
      }
      response = await request(location.href, { redirect: 'error', signal })
    }
    if (!response.ok) {
      const error = new Error(`GitHub ${method} ${path} failed (HTTP ${response.status})`)
      error.status = response.status
      if (response.status === 422) {
        error.conflict = (await response.json()).errors?.some((e) => e.code === 'already_exists')
      }
      throw error
    }
    if (assetSize) {
      const chunks = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > assetSize) {
          throw new Error('Oversized release asset')
        }
        chunks.push(chunk)
      }
      return Buffer.concat(chunks)
    }
    if (response.status !== 204 && response.status !== 202) {
      return response.json()
    }
  }
}

const valid = (asset) => asset.state === 'uploaded' && asset.size > 0
const stale = (asset) => !valid(asset) && Date.parse(asset.updated_at) < Date.now() - 15 * 60000

export async function readRelease(client, tag, options = {}) {
  const expected = macAssets(tag, options)
  const { releaseId } = options
  const release = await client(releaseId ? `releases/${releaseId}` : `releases/tags/${tag}`)
  if (
    (releaseId ? release.id !== releaseId : release.draft !== false) ||
    release.tag_name !== tag
  ) {
    throw new Error('Expected a published release')
  }
  const files = release.assets.filter(valid).map((asset) => asset.name)
  const assets = release.assets.filter((asset) => valid(asset) && expected.includes(asset.name))
  if (options.requireManifest && expected.every((name) => files.includes(name))) {
    validateUpload(
      assets.map((file) => file.name),
      tag,
      'macos',
      options
    )
    await verifyMacAssets(assets, tag, options.publicKey, (file) =>
      client(`releases/assets/${file.id}`, 'GET', undefined, file.size)
    )
  }
  return { ...release, files, ready: macReady(files, tag, { ...options, verified: true }) }
}

export async function localAssets(directory, tag, policy) {
  const names = readdirSync(directory).sort()
  validateUpload(names, tag, 'macos', policy)
  const files = names.map((name) => {
    const path = join(directory, name)
    const stat = lstatSync(path)
    if (!stat.isFile() || !stat.size) {
      throw new Error('Expected regular, nonempty assets')
    }
    return { name, path, size: stat.size }
  })
  if (policy.requireManifest) {
    await verifyMacAssets(files, tag, policy.publicKey)
  }
  return files
}

export async function publish({
  tag,
  token,
  directory = 'release-assets',
  request,
  pause = sleep,
  policy = macPolicy(tag),
  releaseId
}) {
  const client = api(source, token, request)
  const manifestOptions = { ...policy, releaseId }
  const files = await localAssets(directory, tag, policy)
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
  if (releaseId) {
    return true
  }
  const body = buildNotes({
    existing: final.body ?? '',
    files: final.files,
    tag,
    previous: () => ({ tag: tag.split('-')[0] }),
    subjects: (prev) => history(prev, tag, tag),
    ...policy,
    verified: final.ready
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
  const manifestOptions = options.policy ?? macPolicy(tag)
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
  const policy = macPolicy(tag)
  const output = (key, value) => appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`)
  if (mode === '--check' || mode === '--preflight') {
    const check = mode === '--check'
    let ready = false
    try {
      ready = (await readRelease(api(source, token), tag, policy)).ready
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
    output('published', await publish({ tag, token, policy }))
  } else if (mode === '--validate-local') {
    await localAssets('release-assets/macos', tag, policy)
  } else if (mode === '--publish-direct' || mode === '--refresh') {
    const releaseId = Number(env.RELEASE_ID)
    if (!Number.isSafeInteger(releaseId) || releaseId <= 0) {
      throw new Error('Invalid release ID')
    }
    if (mode === '--publish-direct') {
      await publish({ tag, token, policy, releaseId, directory: 'release-assets/macos' })
    } else {
      const release = await readRelease(api(source, token), tag, { ...policy, releaseId })
      if (env.MACOS_RESULT === 'success' && !release.ready) {
        throw new Error('Incomplete macOS release')
      }
      process.stdout.write(
        buildNotes({
          existing: readFileSync(0, 'utf8'),
          files: release.files,
          tag,
          previous: () => ({ tag: tag.split('-')[0] }),
          subjects: (prev) => history(prev, tag, tag),
          ...policy,
          verified: release.ready
        })
      )
    }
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
      policy
    })
    if (summary) {
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`)
    }
  } else {
    throw new Error('Unknown macOS race command')
  }
}
