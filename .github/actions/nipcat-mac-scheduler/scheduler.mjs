import { setTimeout as sleep } from 'node:timers/promises'

const minute = 60_000
export const projects = {
  'NipcatStudio/orca': {
    event: 'nipcat-macos-backfill',
    workflow: 'build-macos.yml',
    title: 'Private macOS Build',
    check: 'config/scripts/release/nipcat-mac-race.mjs'
  },
  'NipcatStudio/t3code': {
    event: 't3code-macos-backfill',
    workflow: 'build-t3code-macos.yml',
    title: 'Private T3 Code macOS Build',
    check: 'scripts/release/nipcat-mac-race.mjs'
  }
}

// Never replay a POST with an uncertain outcome. Reads are retried by the watch loop.
export function github(repo, token, request = fetch) {
  return async (path, data) => {
    const response = await request(`https://api.github.com/repos/${repo}/${path}`, {
      method: data ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: data && JSON.stringify(data),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000)
    })
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`)
    if (!data) return response.json()
  }
}

export async function privateState(api, project, tag, id) {
  const title = `${project.title} ${tag} #${id}`
  const { workflow_runs: runs } = await api(
    `actions/workflows/${project.workflow}/runs?event=repository_dispatch&per_page=100`
  )
  const run = runs.find((r) => r.display_title === title)
  if (!run) return 'missing'
  if (run.status === 'completed') return run.conclusion ?? 'failure'
  if (run.status !== 'in_progress') return 'queued'
  // The hosted preflight runs even when the Mac is offline.
  const { jobs } = await api(`actions/runs/${run.id}/jobs`)
  const build = jobs.find((job) => job.name === 'build')
  return build && ['in_progress', 'completed'].includes(build.status) ? 'started' : 'queued'
}

export async function schedule({
  repo,
  tag,
  commit,
  id,
  runId,
  api,
  ready,
  now = Date.now,
  pause = sleep,
  warn = console.warn
}) {
  const project = projects[repo]
  if (!project || !/^[0-9a-f]{40}$/.test(commit)) throw new Error('Unverified release target')
  if (!api) return 'cloud'
  try {
    await api('dispatches', {
      event_type: project.event,
      client_payload: {
        source_repo: repo,
        tag,
        version: tag.slice(1),
        commit_sha: commit,
        request_id: id,
        source_run_id: runId
      }
    })
  } catch {
    warn('Private dispatch could not be confirmed. Using hosted macOS.')
    return 'cloud'
  }

  const start = now()
  let started = false
  let warned = false
  let previous
  for (;;) {
    let state
    try {
      state = await privateState(api, project, tag, id)
    } catch {
      state = 'unknown'
      if (!warned) warn('Private run status unavailable. Checking published assets directly.')
      warned = true
    }
    if (state !== previous) console.log('Private macOS status:', state)
    previous = state
    const elapsed = now() - start
    started ||= state === 'started'
    const finished = !['missing', 'queued', 'unknown', 'started'].includes(state)
    // Missing Actions read access is different from a confirmed idle queue.
    const limit = started ? 35 * minute : state === 'unknown' ? 15 * minute : 3 * minute
    if (finished || state === 'unknown' || elapsed >= limit) {
      try {
        if (await ready()) return 'private_complete'
      } catch {
        // Never report success without verification. The cloud job checks again.
        warn('Could not verify release assets.')
      }
      if (finished || elapsed >= limit) {
        warn(`Private build incomplete (${state}). Using hosted macOS.`)
        return 'cloud'
      }
    }
    await pause(30_000)
  }
}

export function lostQueue(job) {
  return (
    ['cancelled', 'abandoned'].includes(job?.conclusion) &&
    !job.runner_name &&
    !job.steps?.length &&
    Date.parse(job.completed_at) - Date.parse(job.created_at) >= 15 * minute - 5000
  )
}

export async function reconcile({
  api,
  tag,
  id,
  attempt,
  runId,
  runAttempt,
  ready,
  pause = sleep
}) {
  if (![1, 2].includes(attempt) || (await ready())) return false
  const path = `actions/runs/${runId}`
  const { jobs } = await api(`${path}/attempts/${runAttempt}/jobs`)
  if (!lostQueue(jobs.find((j) => j.name === 'build-macos'))) return false
  await pause(45_000)
  if (await ready()) return false
  const run = await api(path)
  if (run.status !== 'in_progress' || run.conclusion) return false
  await api('actions/workflows/nipcat-macos-backfill.yml/dispatches', {
    ref: 'main',
    inputs: {
      tag,
      request_id: id,
      cloud_attempt: String(attempt + 1),
      skip_private_dispatch: 'true'
    }
  })
  return true
}
