import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const cloud = (reason) => ({ route: 'cloud', reason })

export async function routeMac({
  forceCloud = false,
  skipPrivateDispatch = false,
  builderRepo,
  builderToken,
  requiredLabels = ['self-hosted', 'macOS', 'ARM64'],
  dispatch,
  request = fetch
}) {
  if (forceCloud) {
    return cloud('Cloud requested')
  }
  if (skipPrivateDispatch) {
    return cloud('Cloud retry')
  }
  if (
    !builderToken?.trim() ||
    !/^[\w-]+\/[\w-][\w.-]*$/.test(builderRepo ?? '') ||
    builderRepo.toLowerCase() === 'nipcatstudio/orca'
  ) {
    return cloud('Private builder unavailable')
  }
  const api = `https://api.github.com/repos/${builderRepo}`
  const labels = requiredLabels.map((label) => label.toLowerCase())
  const options = {
    headers: { Authorization: `Bearer ${builderToken}`, Accept: 'application/vnd.github+json' },
    redirect: 'error',
    signal: AbortSignal.timeout(10000)
  }
  let selected
  try {
    for (let page = 1; ; page++) {
      const response = await request(`${api}/actions/runners?per_page=100&page=${page}`, options)
      if (!response.ok) {
        break
      }
      const { runners, total_count: count } = await response.json()
      for (const runner of runners) {
        if (runner.status !== 'online' || runner.busy !== false) {
          continue
        }
        const names = runner.labels.map((label) => label.name.toLowerCase())
        if (!labels.every((label) => names.includes(label))) {
          continue
        }
        selected = runner
        break
      }
      if (selected || !runners.length || !(page * 100 < count)) {
        break
      }
    }
  } catch {
    // A failed probe must not consume the dispatch timeout.
    selected = undefined
  }
  try {
    if (dispatch) {
      const response = await request(`${api}/dispatches`, {
        ...options,
        signal: AbortSignal.timeout(10000),
        method: 'POST',
        headers: { ...options.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ event_type: 'nipcat-macos-backfill', client_payload: dispatch })
      })
      if (!response.ok) {
        return cloud('Private dispatch failed')
      }
    }
    if (!selected) {
      return dispatch
        ? { route: 'race', reason: 'Private request queued, no confirmed idle runner' }
        : cloud('No confirmed idle runner')
    }
    return {
      route: 'private_runner',
      runnerName: selected.name,
      busy: selected.busy,
      reason: 'Runner available'
    }
  } catch {
    return cloud('Private builder request failed or timed out')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  const labels = env.NIPCAT_MAC_BUILDER_LABELS?.split(/[,\s]+/).filter(Boolean)
  const result = await routeMac({
    builderRepo: env.NIPCAT_MAC_BUILDER_REPO,
    builderToken: env.NIPCAT_MAC_BUILDER_TOKEN,
    requiredLabels: labels?.length ? labels : undefined,
    skipPrivateDispatch: env.SKIP_PRIVATE_DISPATCH === 'true',
    forceCloud: env.FORCE_CLOUD === 'true',
    dispatch: process.argv.includes('--dispatch')
      ? {
          tag: env.TAG,
          commit_sha: env.COMMIT_SHA,
          source_repo: env.GITHUB_REPOSITORY,
          source_run_id: env.GITHUB_RUN_ID,
          request_id: env.REQUEST_ID || ''
        }
      : undefined
  })
  console.log(`${result.route} ${result.reason}`)
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `route=${result.route}\n`)
  }
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `${
        result.route === 'private_runner'
          ? '已转交私有 macOS 构建机'
          : result.route === 'race'
            ? '私有与托管 macOS 同时排队'
            : '转入 GitHub 托管 macOS 队列'
      } · ${result.reason}\n`
    )
  }
}
