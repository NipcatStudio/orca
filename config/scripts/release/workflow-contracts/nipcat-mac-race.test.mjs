import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { expect, it } from 'vitest'
import { parse } from 'yaml'

const workflows = new URL('../../../../.github/workflows/', import.meta.url)
const backfill = parse(readFileSync(new URL('nipcat-macos-backfill.yml', workflows), 'utf8'))
const builder = parse(
  readFileSync(new URL('../private-mac-runner-workflow.example.yml', import.meta.url), 'utf8')
)

function evaluateReconcile(source, { skip, route, result }) {
  const fields = new Map([
    ['needs.verify-and-route.outputs.skip', skip],
    ['needs.verify-and-route.outputs.route', route],
    ['needs.build-macos.result', result]
  ])
  const tokens = source.match(/'[^']*'|[\w.-]+|==|!=|&&|\|\||\S/g)
  function consume(expected) {
    if (tokens.shift() !== expected) {
      throw new Error(`Expected ${expected} in ${source}`)
    }
  }
  function primary() {
    if (tokens[0] === '(') {
      consume('(')
      const value = or()
      consume(')')
      return value
    }
    const [field, operator, literal] = tokens.splice(0, 3)
    if (!fields.has(field) || !['==', '!='].includes(operator) || !/^'[^']*'$/.test(literal)) {
      throw new Error(`Invalid comparison in ${source}`)
    }
    const equal = fields.get(field).toLowerCase() === literal.slice(1, -1).toLowerCase()
    return operator === '==' ? equal : !equal
  }
  function and() {
    let value = primary()
    while (tokens[0] === '&&') {
      consume('&&')
      const right = primary()
      value = value && right
    }
    return value
  }
  function or() {
    let value = and()
    while (tokens[0] === '||') {
      consume('||')
      const right = and()
      value = value || right
    }
    return value
  }
  for (const token of ['always', '(', ')', '&&']) {
    consume(token)
  }
  const value = or()
  if (tokens.length) {
    throw new Error(`Unexpected token ${tokens[0]} in ${source}`)
  }
  return value
}

for (const skip of ['false', 'true']) {
  for (const route of ['cloud', 'private_complete', '']) {
    it.each(['success', 'failure', 'cancelled', 'skipped', 'abandoned'])(
      `evaluates reconcile-cloud for skip=${skip}, route='${route}', result=%s`,
      (result) => {
        const expected =
          skip === 'false' &&
          route === 'cloud' &&
          ['cancelled', 'abandoned'].includes(result)
        expect(
          evaluateReconcile(backfill.jobs['reconcile-cloud'].if, { skip, route, result })
        ).toBe(expected)
      }
    )
  }
}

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

it('gates expensive build steps and upload on both paths', () => {
  for (const [flow, suffix] of [
    [backfill, '-macos'],
    [builder, '']
  ]) {
    const build = flow.jobs[`build${suffix}`]
    expect(build.steps[1].run).toContain('nipcat-mac-policy.sh')
    expect(build.steps[2].run).toContain('--check')
    expect(build.steps[2].env).toBe(undefined)
    expect(JSON.stringify(flow)).not.toContain('NIPCAT_MAC_REQUIRE_MANIFEST')
    for (const step of build.steps.slice(3)) {
      expect(step.if).toContain("steps.ready.outputs.already_ready != 'true'")
    }
    const upload = flow.jobs[`upload${suffix}`]
    expect(upload.if).toContain("outputs.already_ready != 'true'")
    expect(JSON.stringify(flow)).not.toMatch(/--clobber|"fetch-depth":0/)
  }
})

it('uses a pinned scheduler and keeps private credentials out of cloud retries', () => {
  const jobs = backfill.jobs
  const route = jobs['verify-and-route'].steps.at(-1)
  const reconcile = jobs['reconcile-cloud'].steps.at(-1)
  const legacyScheduler = ['nipcat', 'mac', 'scheduler'].join('-')
  expect(existsSync(new URL(`../actions/${legacyScheduler}`, workflows))).toBe(false)
  expect(route.uses).toMatch(/^NipcatStudio\/macos-build-action@[a-f0-9]{40}$/)
  expect(route.with).toEqual({
    commit: '${{ steps.verify.outputs.commit_sha }}',
    cloud_only: '${{ inputs.force_cloud || inputs.skip_private_dispatch }}',
    check_script: 'config/scripts/release/nipcat-mac-race.mjs',
    dispatch_event: 'nipcat-macos-backfill',
    private_workflow: 'build-macos.yml',
    private_title_prefix: 'Private macOS Build'
  })
  expect(reconcile.uses).toBe(route.uses)
  expect(reconcile.with).toEqual({
    mode: 'reconcile',
    attempt: '${{ inputs.cloud_attempt }}',
    check_script: 'config/scripts/release/nipcat-mac-race.mjs'
  })
  expect(JSON.stringify(jobs['reconcile-cloud'])).not.toContain('NIPCAT_MAC_BUILDER_TOKEN')
  expect(JSON.stringify([backfill, builder])).not.toMatch(/--cancel-(public|private)/)
})
