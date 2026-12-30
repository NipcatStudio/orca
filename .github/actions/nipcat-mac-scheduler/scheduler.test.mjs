import assert from 'node:assert/strict'
import test from 'node:test'
import { github, lostQueue, projects, reconcile, schedule } from './scheduler.mjs'

const tag = 'v1.2.3-nipcat.4'
const id = '456'
const commit = 'a'.repeat(40)
const base = { repo: 'NipcatStudio/orca', tag, commit, id, runId: '123', warn() {} }

function fixture(states, ready = false, repo = base.repo) {
  const posts = []
  let time = 0
  let status
  const config = projects[repo]
  const options = {
    ...base,
    repo,
    ready: () => ready,
    now: () => time,
    pause: (ms) => {
      time += ms
    },
    api: async (path, data) => {
      if (data) return posts.push({ path, data })
      if (path.includes('workflows/')) {
        assert.ok(path.includes(config.workflow))
        status = states.length > 1 ? states.shift() : states[0]
        if (status === 'unknown') throw new Error('403')
        const run = {
          id: 7,
          display_title: config.title + ' ' + tag + ' #' + id,
          status: ['success', 'failure', 'cancelled'].includes(status)
            ? 'completed'
            : 'in_progress',
          conclusion: status
        }
        return {
          workflow_runs: [
            {
              ...run,
              id: 8,
              display_title: run.display_title + '9',
              status: 'completed',
              conclusion: 'failure'
            },
            ...(status === 'missing' ? [] : [run])
          ]
        }
      }
      assert.equal(path, 'actions/runs/7/jobs')
      return {
        jobs: [
          { name: 'preflight', status: 'completed' },
          { name: 'build', status }
        ]
      }
    }
  }
  return { options, posts, elapsed: () => time }
}

for (const repo of Object.keys(projects)) {
  test(repo + ' waits for the matching request and verifies the release', async () => {
    const f = fixture(['missing', 'queued', 'in_progress', 'success'], true, repo)
    assert.equal(await schedule(f.options), 'private_complete')
    assert.equal(f.elapsed(), 90_000)
    assert.deepEqual(f.posts, [
      {
        path: 'dispatches',
        data: {
          event_type: projects[repo].event,
          client_payload: {
            source_repo: repo,
            tag,
            version: tag.slice(1),
            commit_sha: commit,
            request_id: id,
            source_run_id: '123'
          }
        }
      }
    ])
  })
}
for (const [state, minutes] of [
  ['queued', 3],
  ['missing', 3],
  ['unknown', 15],
  ['in_progress', 35],
  ['failure', 0],
  ['cancelled', 0],
  ['success', 0]
]) {
  test('falls back once for ' + state + ' without verified assets', async () => {
    const f = fixture([state])
    assert.equal(await schedule(f.options), 'cloud')
    assert.equal(f.elapsed(), minutes * 60_000)
    assert.equal(f.posts.length, 1)
  })
}
test('public assets suffice when private status is forbidden', async () => {
  assert.equal(await schedule(fixture(['unknown'], true).options), 'private_complete')
})
test('cloud only, dispatch refusal and invalid commit', async () => {
  assert.equal(await schedule(base), 'cloud')
  assert.equal(
    await schedule({
      ...base,
      api: async () => {
        throw new Error('403')
      }
    }),
    'cloud'
  )
  await assert.rejects(schedule({ ...base, commit: 'main' }))
})
test('never forwards a token to redirects and surfaces 403', async () => {
  const api = github('owner/repo', 'test', async (url, opts) => {
    assert.equal(opts.redirect, 'error')
    assert.equal(opts.headers.Authorization, 'Bearer test')
    return new Response(null, { status: 403 })
  })
  await assert.rejects(api('dispatches', {}), /403/)
})
const lost = {
  name: 'build-macos',
  conclusion: 'cancelled',
  created_at: '2026-01-01T00:00:00Z',
  completed_at: '2026-01-01T00:15:00Z',
  steps: []
}
test('never retries assigned, started, early or failed jobs', () => {
  assert.ok(lostQueue(lost))
  for (const change of [
    { runner_name: 'mac' },
    { steps: [{}] },
    { conclusion: 'failure' },
    { completed_at: '2026-01-01T00:02:00Z' }
  ])
    assert.ok(!lostQueue({ ...lost, ...change }))
})
test('retry only cloud and stop on cancellation, completion or attempt 3', async () => {
  const calls = []
  let active = true
  const options = {
    ...base,
    runAttempt: '1',
    attempt: 1,
    ready: () => false,
    pause: () => {},
    api: async (path, data) => {
      if (data) calls.push(data.inputs)
      return path.endsWith('/jobs')
        ? { jobs: [lost] }
        : { status: active ? 'in_progress' : 'completed' }
    }
  }
  assert.equal(await reconcile(options), true)
  assert.equal(await reconcile({ ...options, attempt: 3 }), false)
  let count = 0
  assert.equal(await reconcile({ ...options, ready: () => ++count === 2 }), false)
  active = false
  assert.equal(await reconcile(options), false)
  assert.deepEqual(calls, [
    { tag, request_id: id, cloud_attempt: '2', skip_private_dispatch: 'true' }
  ])
})
test('a failed release check cannot turn a successful job into verified assets', async () => {
  const f = fixture(['success'])
  assert.equal(
    await schedule({
      ...f.options,
      ready: () => {
        throw new Error('offline')
      }
    }),
    'cloud'
  )
})
