import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { cancelPeer, lostQueue, publish, readRelease, reconcile } from './nipcat-mac-race.mjs'
import { signRelease } from './nipcat-mac-update-sign.mjs'
import { macManifestAsset } from './nipcat-mac-policy.mjs'

const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
  publicKeyEncoding: { format: 'pem', type: 'spki' }
})

const tag = 'v1.2.3-nipcat.1'
const zip = 'Orca-1.2.3-nipcat.1-arm64-mac.zip'
const names = [
  zip,
  `${zip}.blockmap`,
  'orca-macos-arm64.dmg',
  'orca-macos-arm64.dmg.blockmap',
  'latest-mac.yml'
]
const complete = names.map((name, id) => ({
  id,
  name,
  state: 'uploaded',
  size: name.length,
  digest: `sha256:${createHash('sha256').update(name).digest('hex')}`
}))
const release = (assets) => ({
  id: 10,
  draft: false,
  tag_name: tag,
  assets,
  body: '发布说明\n<!-- nipcat-downloads:start -->\n旧版\n<!-- nipcat-downloads:end -->'
})
const token = 'test'
const builderRepo = 'example/builder'

function runCheck(mode, status, ghToken = '', assets = [], extraEnv = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'check-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const output = join(directory, 'output')
  const summary = join(directory, 'summary')
  writeFileSync(output, '')
  writeFileSync(summary, '')
  const mock = `
    import childProcess from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    childProcess.execFileSync = (_, args) => args[0] === 'ls-tree'
      ? (process.env.TAGGED_PUBLIC_KEY ? 'release-key.json' : '')
      : JSON.stringify({publicKey: process.env.TAGGED_PUBLIC_KEY})
    syncBuiltinESMExports()
    globalThis.fetch = async (_, { headers }) => {
      const expected = process.env.GH_TOKEN ? 'Bearer ' + process.env.GH_TOKEN : undefined
      if (headers.Authorization !== expected) throw new Error('Unexpected authorization')
      return Response.json(${JSON.stringify(release(assets))}, { status: ${status} })
    }
  `
  const script = join(import.meta.dirname, 'nipcat-mac-race.mjs')
  const result = spawnSync(
    process.execPath,
    ['--import', `data:text/javascript,${encodeURIComponent(mock)}`, script, mode],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        TAG: tag,
        GH_TOKEN: ghToken,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        ...extraEnv
      }
    }
  )
  return {
    code: result.status,
    stderr: result.stderr,
    output: readFileSync(output, 'utf8'),
    summary: readFileSync(summary, 'utf8')
  }
}

it.each([403, 429])('continues packaging on HTTP %i only for anonymous --check', (status) => {
  const result = runCheck('--check', status)
  expect(result).toMatchObject({ code: 0, output: 'already_ready=false\n', summary: '' })
  expect(result.stderr).toMatch(new RegExp(`::warning::.*HTTP ${status}.*preflight.*upload`))
  for (const [mode, ghToken] of [
    ['--check', token],
    ['--preflight', ''],
    ['--preflight', token]
  ]) {
    const failure = runCheck(mode, status, ghToken)
    expect(failure).toMatchObject({ code: 1, output: '', summary: '' })
    expect(failure.stderr).toContain(`failed (HTTP ${status})`)
  }
})

it('skips only complete releases and keeps unrelated check failures fatal', () => {
  expect(runCheck('--check', 200, '', complete)).toMatchObject({
    code: 0,
    output: 'already_ready=true\n',
    summary: 'All required macOS assets are already available.\n'
  })
  const env = { TAGGED_PUBLIC_KEY: publicKey }
  expect(runCheck('--check', 200, '', complete, env)).toMatchObject({
    code: 0,
    output: 'already_ready=false\n'
  })
  const fake = { ...complete[0], name: macManifestAsset }
  expect(runCheck('--preflight', 200, token, [...complete, fake], env)).toMatchObject({
    code: 1,
    output: ''
  })
  for (const result of [
    runCheck('--check', 200, '', complete.slice(1)),
    runCheck('--check', 404)
  ]) {
    expect(result).toEqual({ code: 0, stderr: '', output: 'already_ready=false\n', summary: '' })
  }
  expect(runCheck('--check', 500)).toMatchObject({ code: 1, output: '', summary: '' })
})

it('binds release readiness to the signed ZIP metadata and all five actual build digests', async () => {
  const options = { ...fixture(), policy: { requireManifest: true, publicKey } }
  const assets = []
  const writes = []
  const bytes = (name) => readFileSync(join(options.directory, name))
  const request = async (url, { method, body, headers }) => {
    const location = new URL(url)
    if (location.hostname === 'release-assets.githubusercontent.com') {
      expect(headers?.Authorization).toBeUndefined()
      return new Response(bytes(assets[Number(location.pathname.slice(1))].name))
    }
    if (method === 'GET') {
      if (location.pathname.includes('/releases/assets/')) {
        return Response.redirect(
          `https://release-assets.githubusercontent.com/${location.pathname.split('/').at(-1)}`,
          302
        )
      }
      return Response.json(release(assets))
    }
    if (method === 'POST') {
      const name = location.searchParams.get('name')
      const data = Buffer.from(await body.arrayBuffer())
      assets.push({
        id: assets.length,
        name,
        state: 'uploaded',
        size: data.length,
        digest: `sha256:${createHash('sha256').update(data).digest('hex')}`
      })
      writes.push(name)
    } else if (method === 'PATCH') {
      writes.push('notes')
    }
    return Response.json({})
  }
  await expect(publish({ ...options, request })).rejects.toThrow(/Invalid/)
  const version = tag.slice(1)
  const latest = {
    version,
    files: [
      { url: zip, size: zip.length, sha512: createHash('sha512').update(zip).digest('base64') }
    ],
    vendor: { daemonProtocolVersion: 1 }
  }
  writeFileSync(join(options.directory, 'latest-mac.yml'), JSON.stringify(latest))
  await signRelease({ ...options, version, privateKey, publicKey, minSystemVersion: '13.0' })
  writeFileSync(join(options.directory, zip), 'different build')
  await expect(publish({ ...options, request })).rejects.toThrow()
  expect(writes).toEqual([])
  writeFileSync(join(options.directory, zip), zip)
  expect(await publish({ ...options, request })).toBe(true)
  expect(writes).toHaveLength(7)
  expect(writes.slice(-2)).toEqual(['latest-mac.yml', 'notes'])
  const client = async (path) =>
    path.startsWith('releases/assets/')
      ? bytes(assets[Number(path.split('/').at(-1))].name)
      : release(assets)
  expect((await readRelease(client, tag, options.policy)).ready).toBe(true)
  const disk = assets.find((asset) => asset.name.endsWith('.dmg'))
  const original = disk.digest
  disk.digest = 'sha256:other'
  await expect(readRelease(client, tag, options.policy)).rejects.toThrow(/Mismatched/)
  disk.digest = original
  const metadata = join(options.directory, 'latest-mac.yml')
  writeFileSync(metadata, JSON.stringify({ ...latest, version: '1.2.3-nipcat.2' }))
  await expect(readRelease(client, tag, options.policy)).rejects.toThrow(/disagree/)
  writeFileSync(metadata, JSON.stringify(latest))
  const envelope = JSON.parse(bytes(macManifestAsset))
  envelope.signature = Buffer.alloc(64).toString('base64')
  writeFileSync(join(options.directory, macManifestAsset), JSON.stringify(envelope))
  await expect(readRelease(client, tag, options.policy)).rejects.toThrow(/signature/)
})
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'assets-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  for (const name of names) {
    writeFileSync(join(directory, name), name)
  }
  return { directory, token, tag, policy: { requireManifest: false }, pause: async () => {} }
}

it.each([403, 429])('rejects HTTP %i when checking the release for upload', async (status) => {
  const request = async () => new Response(null, { status })
  for (const ghToken of ['', token]) {
    await expect(publish({ ...fixture(), token: ghToken, request })).rejects.toMatchObject({
      status
    })
  }
})

it('requires a published tag with all five uploaded nonempty files before skipping', async () => {
  const check = (assets) => readRelease(async () => release(assets), tag)
  expect((await check(complete)).ready).toBe(true)
  for (const change of [{ size: 0 }, { state: 'starter' }, { name: 'other' }]) {
    expect((await check([{ ...complete[0], ...change }, ...complete.slice(1)])).ready).toBe(false)
  }
  await expect(
    readRelease(async () => ({ ...release(complete), draft: true }), tag)
  ).rejects.toThrow()
})

it('validates the exact local set even if the remote is ready, then skips all writes', async () => {
  const options = fixture()
  const calls = []
  const request = async (_, { method }) => {
    calls.push(method)
    return Response.json(release(complete))
  }
  expect(await publish({ ...options, request })).toBe(false)
  const file = join(options.directory, zip)
  writeFileSync(file, '')
  await expect(publish({ ...options, request })).rejects.toThrow()
  rmSync(file)
  symlinkSync(join(options.directory, names[1]), file)
  await expect(publish({ ...options, request })).rejects.toThrow()
  writeFileSync(join(options.directory, 'extra'), 'extra')
  await expect(publish({ ...options, request })).rejects.toThrow()
  expect(calls).toEqual(['GET'])
})

it('uploads only missing files, repairs stale incomplete assets by id and updates notes last', async () => {
  let assets = [complete[0], { ...complete[1], size: 0, updated_at: '2020-01-01T00:00:00Z' }]
  const writes = []
  const request = async (url, { method, body }) => {
    if (method === 'GET') {
      return Response.json(release(assets))
    }
    if (method === 'DELETE') {
      writes.push(new URL(url).pathname)
      assets = assets.slice(0, 1)
      return new Response(null, { status: 204 })
    }
    if (method === 'POST') {
      const name = new URL(url).searchParams.get('name')
      expect(await body.text()).toBe(name)
      assets.push(complete.find((a) => a.name === name))
      writes.push(name)
    } else {
      expect(assets).toEqual(complete)
      expect(JSON.parse(body).body).toContain('首次运行')
      writes.push('notes')
    }
    return Response.json({})
  }
  expect(await publish({ ...fixture(), request })).toBe(true)
  expect(writes).toEqual(['/repos/NipcatStudio/orca/releases/assets/1', ...names.slice(1), 'notes'])
})

it('stops writing on concurrent 422 and accepts only a confirmed five-file winner', async () => {
  for (const winner of [true, false]) {
    let posts = 0
    const request = async (_, { method }) => {
      if (method === 'GET') {
        return Response.json(release(posts && winner ? complete : []))
      }
      posts++
      return Response.json({ errors: [{ code: 'already_exists' }] }, { status: 422 })
    }
    const result = publish({ ...fixture(), request })
    if (winner) {
      expect(await result).toBe(false)
    } else {
      await expect(result).rejects.toThrow(/incomplete/)
    }
    expect(posts).toBe(1)
  }
})

it('allows only one of two concurrent builds to publish a complete set', async () => {
  const first = fixture()
  const second = fixture()
  for (const name of names) {
    writeFileSync(join(second.directory, name), `other-${name}`)
  }
  const uploaded = new Map()
  const notes = []
  const { promise, resolve } = Promise.withResolvers()
  const request = async (url, { method, body }) => {
    if (method === 'GET') {
      return Response.json(release(complete.filter((asset) => uploaded.has(asset.name))))
    }
    if (method === 'PATCH') {
      notes.push(JSON.parse(body))
      resolve()
      return Response.json({})
    }
    const name = new URL(url).searchParams.get('name')
    if (uploaded.has(name)) {
      return Response.json({ errors: [{ code: 'already_exists' }] }, { status: 422 })
    }
    uploaded.set(name, body.text())
    return Response.json({})
  }
  const results = await Promise.all(
    [first, second].map((options) => publish({ ...options, request, pause: () => promise }))
  )
  expect(results.sort()).toEqual([false, true])
  expect(notes).toHaveLength(1)
  const content = await Promise.all(uploaded.values())
  expect([names, names.map((name) => `other-${name}`)]).toContainEqual(content)
})

it('does not mix builds or delete a live upload', async () => {
  for (const partial of [
    { digest: 'different' },
    { state: 'starter', updated_at: new Date().toISOString() }
  ]) {
    let reads = 0
    const request = async (_, { method }) => {
      expect(method).toBe('GET')
      return Response.json(release(reads++ ? complete : [{ ...complete[0], ...partial }]))
    }
    expect(await publish({ ...fixture(), request })).toBe(false)
  }
})

it('cancels only exact peer workflow titles in active states, tolerating permission failures', async () => {
  for (const isPublic of [true, false]) {
    const repo = isPublic ? 'NipcatStudio/orca' : builderRepo
    const file = isPublic ? 'nipcat-macos-backfill.yml' : 'build-macos.yml'
    const title = (isPublic ? 'Nipcat macOS Backfill ' : 'Private macOS Build ') + tag
    const cancelled = []
    const request = async (url, { method }) => {
      const path = new URL(url).pathname
      if (method === 'POST') {
        cancelled.push(path)
        return new Response(null, { status: 403 })
      }
      if (path !== `/repos/${repo}/actions/workflows/${file}/runs`) {
        throw new Error('Wrong workflow')
      }
      const status = new URL(url).searchParams.get('status')
      const id = ['queued', 'waiting', 'in_progress'].indexOf(status)
      return Response.json({
        workflow_runs: [
          { id, status, display_title: title + (isPublic ? ' #42' : '') },
          { id: 5, status, display_title: `${title}0` },
          { id: 6, status: 'completed', display_title: title },
          { id: 7, status, name: title, display_title: `${title}0 #42` }
        ]
      })
    }
    await cancelPeer({ isPublic, tag, builderRepo, token, request })
    expect(cancelled.sort()).toEqual(
      [0, 1, 2].map((id) => `/repos/${repo}/actions/runs/${id}/cancel`)
    )
    let calls = 0
    const unavailable = async () => {
      calls++
      return new Response(null, { status: 404 })
    }
    await cancelPeer({ isPublic, tag, builderRepo, request: unavailable })
    expect(calls).toBe(0)
    await cancelPeer({ isPublic, tag, builderRepo, token, request: unavailable })
    expect(calls).toBe(1)
  }
})

const job = {
  name: 'build-macos',
  conclusion: 'cancelled',
  steps: [],
  runner_name: '',
  created_at: '2026-01-01T00:00:00Z',
  completed_at: '2026-01-01T00:15:00Z'
}

it('rejects assigned, started, failed and early cancelled jobs', () => {
  expect(lostQueue(job)).toBe(true)
  for (const change of [
    { runner_name: 'assigned' },
    { steps: [{}] },
    { conclusion: 'failure' },
    { completed_at: job.created_at }
  ]) {
    expect(lostQueue({ ...job, ...change })).toBe(false)
  }
})

async function retry({
  status = 'queued',
  ready = false,
  readyAfterPause = false,
  cancelled = false,
  assigned = false,
  privateDenied = false,
  build = 'in_progress',
  ...options
} = {}) {
  const posts = []
  const delays = []
  const request = async (url, { method, body }) => {
    if (method === 'POST') {
      posts.push([url, JSON.parse(body)])
      return new Response(null, { status: 204 })
    }
    if (url.includes('/releases/tags/')) {
      return Response.json(release(ready || (readyAfterPause && delays.length) ? complete : []))
    }
    if (url.endsWith('/attempts/1/jobs')) {
      return Response.json({ jobs: [assigned ? { ...job, runner_name: 'assigned' } : job] })
    }
    if (url.endsWith('/runs/100')) {
      return Response.json({ status: 'in_progress', conclusion: cancelled ? 'cancelled' : null })
    }
    if (privateDenied && url.endsWith('/runs/20/jobs')) {
      return new Response(null, { status: 403 })
    }
    if (url.endsWith('/runs/20/jobs')) {
      return Response.json({ jobs: [{ name: 'build', status: build }] })
    }
    if (url.includes('/build-macos.yml/runs?')) {
      return Response.json({
        workflow_runs: status
          ? [
              {
                id: 20,
                status,
                conclusion: status === 'completed' ? 'success' : null,
                display_title: `Private macOS Build ${tag}`
              }
            ]
          : []
      })
    }
    throw new Error('Unexpected request')
  }
  const summary = await reconcile({
    policy: { requireManifest: false },
    token,
    builderToken: token,
    builderRepo,
    request,
    pause: async (ms) => delays.push(ms),
    tag,
    runId: '100',
    runAttempt: '1',
    requestId: '42',
    route: 'race',
    attempt: 1,
    result: 'cancelled',
    ...options
  })
  return { posts, delays, summary }
}

it('retries only cloud after a queue loss and distinguishes hosted preflight from an assigned Mac', async () => {
  for (const options of [
    {},
    { route: 'cloud', result: 'abandoned' },
    { route: 'race', result: 'abandoned' },
    { route: 'cloud', status: null },
    { route: 'cloud', builderToken: '' },
    { status: 'in_progress', build: 'queued', attempt: 2 }
  ]) {
    const { posts, delays, summary } = await retry(options)
    expect(delays).toEqual([45000])
    expect(posts).toEqual([
      [
        'https://api.github.com/repos/NipcatStudio/orca/actions/workflows/nipcat-macos-backfill.yml/dispatches',
        {
          ref: 'main',
          inputs: {
            tag,
            request_id: '42',
            cloud_attempt: options.attempt === 2 ? '3' : '2',
            skip_private_dispatch: 'true'
          }
        }
      ]
    ])
    expect(summary).toContain('已自动补派')
  }
})

it.each(['failure', 'success', 'skipped'])('ignores %s before any API request', async (result) => {
  const request = async () => {
    throw new Error('Unexpected request')
  }
  expect(await retry({ result, request })).toEqual({ posts: [], delays: [], summary: undefined })
})

it('stops at three attempts, on cancellation, completed assets or a working private Mac', async () => {
  for (const options of [
    { attempt: 3 },
    { attempt: 0 },
    { skip: true },
    { route: 'private_runner' },
    { result: 'abandoned', assigned: true },
    { ready: true },
    { readyAfterPause: true },
    { status: 'in_progress' },
    { status: 'completed' },
    { cancelled: true },
    { assigned: true },
    { status: 'in_progress', privateDenied: true }
  ]) {
    expect((await retry(options)).posts).toEqual([])
  }
})
