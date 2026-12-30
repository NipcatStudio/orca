import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { github, projects, reconcile, schedule } from './scheduler.mjs'

const env = process.env
const repo = env.GITHUB_REPOSITORY
const tag = env.TAG
const project = projects[repo]
const runId = env.GITHUB_RUN_ID
const requestId = env.REQUEST_ID || runId
if (
  !project ||
  env.GITHUB_REF !== 'refs/heads/main' ||
  !/^v\d+\.\d+\.\d+-nipcat\.\d+$/.test(tag) ||
  !/^[\w.-]{1,100}$/.test(requestId)
) {
  throw new Error('Invalid macOS release request')
}

// Each caller owns its asset names, signatures, checksums and readiness policy.
function ready() {
  const dir = mkdtempSync(join(env.RUNNER_TEMP, 'mac-check-'))
  const output = join(dir, 'result')
  try {
    const child = { ...env, GITHUB_OUTPUT: output }
    delete child.NIPCAT_MAC_BUILDER_TOKEN
    delete child.NIPCAT_MAC_BUILDER_REPO
    execFileSync(process.execPath, [project.check, '--check'], {
      env: child,
      stdio: 'inherit',
      timeout: 120_000
    })
    return readFileSync(output, 'utf8').trim() === 'already_ready=true'
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const summary = (text) => appendFileSync(env.GITHUB_STEP_SUMMARY, text + '\n')
const common = { tag, runId, ready }
if (env.INPUT_MODE === 'reconcile') {
  const retried = await reconcile({
    ...common,
    id: requestId,
    api: github(repo, env.GH_TOKEN),
    attempt: Number(env.INPUT_ATTEMPT),
    runAttempt: env.GITHUB_RUN_ATTEMPT
  })
  summary(retried ? 'Requeued the unassigned hosted Mac job.' : 'No cloud retry needed.')
} else {
  const builder = env.NIPCAT_MAC_BUILDER_REPO
  const token = env.NIPCAT_MAC_BUILDER_TOKEN
  const allowed =
    /^NipcatStudio\/[\w.-]+$/i.test(builder) && builder.toLowerCase() !== repo.toLowerCase()
  const api = env.INPUT_CLOUD_ONLY !== 'true' && allowed && token ? github(builder, token) : null
  const route = await schedule({
    ...common,
    repo,
    // A rerun of the same release must not attach to the old private job.
    id: `${runId}.${env.GITHUB_RUN_ATTEMPT}`,
    commit: env.INPUT_COMMIT,
    api,
    warn: (message) => console.log('::warning::' + message)
  })
  appendFileSync(env.GITHUB_OUTPUT, `route=${route}\n`)
  summary(route === 'cloud' ? 'Using hosted macOS.' : 'Verified private Mac release assets.')
}
