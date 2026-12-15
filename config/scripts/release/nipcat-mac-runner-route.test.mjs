import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { parse } from 'yaml'
import { routeMac } from './nipcat-mac-runner-route.mjs'

const labels = ['self-hosted', 'macos', 'arm64'].map((name) => ({ name }))
const busy = { name: 'one', status: 'online', busy: true, labels }
const idle = { ...busy, name: 'two', busy: false }
const config = { builderRepo: 'example/builder', builderToken: 'example' }
const dispatch = {
  tag: 'v1.2.3-nipcat.1',
  commit_sha: 'a'.repeat(40),
  source_repo: 'NipcatStudio/orca',
  request_id: '42'
}

it('keeps workflow run names bracket-free with complete expressions after YAML parsing', () => {
  for (const file of [
    '../../../.github/workflows/nipcat-macos-backfill.yml',
    '../../../.github/workflows/nipcat-release.yml',
    '../../../.github/workflows/sync-upstream.yml',
    './private-mac-runner-workflow.example.yml'
  ]) {
    const runName = parse(readFileSync(new URL(file, import.meta.url), 'utf8'))['run-name']
    if (runName === undefined) {
      continue
    }
    expect(runName, file).not.toMatch(/\[|\]/)
    const [prefix, ...expressions] = runName.split('${{')
    expect(prefix, file).not.toContain('}}')
    for (const expression of expressions) {
      expect(expression.split('}}'), file).toHaveLength(2)
    }
  }
})

it('prefers matching idle runners, queues on a busy one and dispatches only the requested build', async () => {
  const request = async (url, options) => {
    if (options.method === 'POST') {
      return new Response(null, {
        status:
          url.endsWith('/dispatches') &&
          options.body ===
            JSON.stringify({ event_type: 'nipcat-macos-backfill', client_payload: dispatch })
            ? 204
            : 400
      })
    }
    return Response.json({ runners: [busy, idle] })
  }
  expect(await routeMac({ ...config, request, dispatch })).toMatchObject({
    route: 'private_runner',
    runnerName: 'two',
    busy: false
  })
  expect(
    await routeMac({ ...config, request: async () => Response.json({ runners: [busy] }) })
  ).toMatchObject({ route: 'private_runner', busy: true })
  expect((await routeMac({ ...config, request, requiredLabels: ['other'] })).route).toBe('cloud')
})

it('falls back on missing configuration, force, offline, probe errors and rejected dispatch', async () => {
  const request = async () => Response.json({ runners: [idle] })
  for (const input of [
    { forceCloud: true },
    { builderToken: '' },
    { builderRepo: '' },
    { request: async () => Response.json({ runners: [{ ...idle, status: 'offline' }] }) },
    {
      request: async () => {
        throw new Error('timeout')
      }
    },
    { request: async () => new Response(null, { status: 403 }) },
    {
      dispatch,
      request: async (url, opts) =>
        opts.method === 'POST' ? new Response(null, { status: 503 }) : request()
    }
  ]) {
    expect((await routeMac({ ...config, request, ...input })).route).toBe('cloud')
  }
})
