import { readFileSync, readdirSync } from 'node:fs'
import { expect, it } from 'vitest'
import { parse } from 'yaml'

const workflows = new URL('../../../../.github/workflows/', import.meta.url)
const backfill = parse(readFileSync(new URL('nipcat-macos-backfill.yml', workflows), 'utf8'))
const builder = parse(
  readFileSync(new URL('../private-mac-runner-workflow.example.yml', import.meta.url), 'utf8')
)

it('isolates the private build from publishing and cancellation credentials', () => {
  expect(readdirSync(workflows).sort()).toEqual([
    'nipcat-macos-backfill.yml',
    'nipcat-release.yml',
    'sync-upstream.yml'
  ])
  for (const name of readdirSync(workflows)) {
    expect(readFileSync(new URL(name, workflows), 'utf8')).not.toMatch(/self-hosted/i)
  }
  expect(Object.keys(builder.jobs)).toEqual(['preflight', 'build', 'upload'])
  expect(builder.jobs.preflight['runs-on']).toBe('ubuntu-latest')
  expect(builder.jobs.upload['runs-on']).toBe('ubuntu-latest')
  expect(builder.jobs.build['runs-on']).toEqual(['self-hosted', 'macOS', 'ARM64'])
  expect(JSON.stringify([builder.env, builder.jobs.build])).not.toMatch(
    /NIPCAT_(RELEASE_UPLOAD|PUBLIC_ACTIONS_CANCEL)_TOKEN/
  )
  expect(JSON.stringify(builder.jobs.upload.steps[0])).toContain('needs.preflight.outputs.pipeline')
  expect(backfill.jobs['build-macos'].permissions).toEqual({ contents: 'read' })
  expect(backfill.jobs['reconcile-cloud'].permissions).toEqual({
    actions: 'write',
    contents: 'read'
  })
  expect(backfill.concurrency['cancel-in-progress']).toBe(false)
})

it('gates expensive build steps, upload and cancellation on both paths', () => {
  for (const [flow, suffix] of [
    [backfill, '-macos'],
    [builder, '']
  ]) {
    const build = flow.jobs[`build${suffix}`]
    expect(build.steps[1].run).toContain('--check')
    expect(build.steps[1].env).toBe(undefined)
    for (const step of build.steps.slice(2)) {
      expect(step.if).toContain("steps.ready.outputs.already_ready != 'true'")
    }
    const upload = flow.jobs[`upload${suffix}`]
    expect(upload.if).toContain("outputs.already_ready != 'true'")
    expect(upload.steps.at(-1).if).toBe("steps.upload.outputs.published == 'true'")
    expect(upload.steps.at(-1)['continue-on-error']).toBe(true)
    expect(JSON.stringify(flow)).not.toMatch(/--clobber|"fetch-depth":0/)
  }
})
