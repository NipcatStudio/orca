import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { projects } from './scheduler.mjs'

for (const [repo, project] of Object.entries(projects)) {
  test(repo + ' runs its own checker without builder credentials', (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'scheduler-'))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    const script = join(cwd, project.check)
    mkdirSync(dirname(script), { recursive: true })
    writeFileSync(
      script,
      `
      import { appendFileSync } from 'node:fs'
      import assert from 'node:assert/strict'
      assert.equal(process.argv[2], '--check')
      assert.equal(process.env.NIPCAT_MAC_BUILDER_TOKEN, undefined)
      assert.equal(process.env.GH_TOKEN, 'public')
      appendFileSync(process.env.GITHUB_OUTPUT, 'already_ready=true\\n')
    `
    )
    const stub = join(cwd, 'api.mjs')
    writeFileSync(
      stub,
      `
      globalThis.fetch = async (url, options) => {
        if (options.method === 'POST') {
          if (JSON.parse(options.body).client_payload.request_id !== '321.2') throw Error()
          return new Response(null,{status:204})
        }
        return Response.json({workflow_runs:[{
          display_title: '${project.title} v1.2.3-nipcat.4 #321.2', status:'completed', conclusion:'success'
        }]})
      }
    `
    )
    const env = {
      GITHUB_REPOSITORY: repo,
      GITHUB_REF: 'refs/heads/main',
      GITHUB_RUN_ID: '321',
      GITHUB_RUN_ATTEMPT: '2',
      TAG: 'v1.2.3-nipcat.4',
      REQUEST_ID: 'original',
      INPUT_COMMIT: 'a'.repeat(40),
      RUNNER_TEMP: cwd,
      GH_TOKEN: 'public',
      NIPCAT_MAC_BUILDER_TOKEN: 'builder',
      NIPCAT_MAC_BUILDER_REPO: 'NipcatStudio/test',
      GITHUB_STEP_SUMMARY: join(cwd, 'summary'),
      GITHUB_OUTPUT: join(cwd, 'outputs')
    }
    for (const cloud of ['false', 'true']) {
      execFileSync(process.execPath, ['--import', stub, join(import.meta.dirname, 'index.mjs')], {
        cwd,
        env: { ...env, INPUT_CLOUD_ONLY: cloud },
        timeout: 5000
      })
    }
    assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'route=private_complete\nroute=cloud\n')
  })
}
