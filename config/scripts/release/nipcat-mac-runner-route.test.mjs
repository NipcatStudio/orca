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
  source_run_id: '123',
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

it('dispatches once even if no idle runner can be confirmed', async () => {
  for (const [probe, route] of [
    [() => Response.json({ runners: [busy, idle] }), 'private_runner'],
    [() => Response.json({ runners: [busy] }), 'race'],
    [() => Response.json({ runners: [{ ...idle, status: 'offline' }] }), 'race'],
    [() => Response.json({ runners: [{ ...idle, labels: [] }] }), 'race'],
    [() => new Response(null, { status: 403 }), 'race'],
    [
      () => {
        throw new Error('timeout')
      },
      'race'
    ]
  ]) {
    const sent = []
    const request = async (url, options) => {
      if (options.method !== 'POST') {
        return probe()
      }
      sent.push([url, JSON.parse(options.body)])
      return new Response(null, { status: 204 })
    }
    expect((await routeMac({ ...config, request, dispatch })).route).toBe(route)
    expect(sent).toEqual([
      [
        'https://api.github.com/repos/example/builder/dispatches',
        { event_type: 'nipcat-macos-backfill', client_payload: dispatch }
      ]
    ])
  }
})

it('bypasses private requests for retries, forced cloud and invalid configuration', async () => {
  let calls = 0
  for (const options of [
    { forceCloud: true },
    { skipPrivateDispatch: true },
    { builderRepo: 'nipcatstudio/ORCA' },
    { builderToken: '' },
    { builderRepo: '' }
  ]) {
    const request = async () => {
      calls++
    }
    expect((await routeMac({ ...config, dispatch, request, ...options })).route).toBe('cloud')
  }
  expect(calls).toBe(0)
})

it('falls back to cloud if dispatch fails even for an idle runner', async () => {
  for (const fail of [
    () => new Response(null, { status: 403 }),
    () => {
      throw new Error('timeout')
    }
  ]) {
    const request = async (_, options) =>
      options.method === 'POST' ? fail() : Response.json({ runners: [idle] })
    expect((await routeMac({ ...config, dispatch, request })).route).toBe('cloud')
  }
})
