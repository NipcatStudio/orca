import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { parsePluginManifest } from '../../../shared/plugins/manifest/plugin-manifest'
import { validatePluginFile } from '../../../shared/plugins/installation/plugin-file-validation'
import { WORKER_EVENTS, WORKER_METHODS } from '../../../shared/plugins/workers/plugin-host-protocol'
import {
  pluginEvent,
  pluginRequest,
  pluginResult,
  type PluginEnvelope
} from '../../../shared/plugins/frames/plugin-protocol'
import { validateDeclaredPluginArtifacts } from '../artifacts/plugin-artifact-validation'
import { validatePluginHostCalls } from '../artifacts/plugin-host-call-validation'
import { createPluginWorkerRuntime } from '../workers/child-runtime/plugin-host-runtime'
import { registerPluginWorkerSourceHooks } from '../workers/child-runtime/plugin-worker-source-hooks'

const PLUGIN_ROOT = resolve('examples/plugins/review-viewer')

type ProvidersModule = {
  createReviewProviderClient: (deps: {
    settings: {
      buildsDirs: string[]
      httpProviderUrl: string
      httpTokenPath: string
      defaultProject: string
      providerMode: 'auto' | 'cli' | 'http'
    }
    manifests: Record<string, unknown>[]
    activeWorkspacePath: string | null
    tracker: {
      register: (id: string, pid: number, kill: () => void) => void
      has: (id: string) => boolean
      count: () => number
      stop: (id?: string) => string[]
    }
    fetchImpl?: typeof fetch
    execRunner?: (
      file: string,
      args: readonly string[],
      options: { cwd: string; timeoutMs: number }
    ) => Promise<{ code: number; stdout: string; stderr: string }>
    spawnRunner?: (
      command: string,
      args: readonly string[],
      options: { cwd: string }
    ) => { pid?: number; killed: boolean; kill: () => boolean; once: () => void; unref: () => void }
  }) => {
    healthz: () => Promise<{ ok: boolean; url?: string; detail?: string } | undefined>
    list: () => Promise<{ builds: Record<string, unknown>[] }>
    status: (input: { project?: string; commit: string }) => Promise<Record<string, unknown>>
    launch: (build: Record<string, unknown>) => Promise<Record<string, unknown>>
    stop: (buildId?: string) => Promise<Record<string, unknown>>
    jump: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
    openUrl: (url: string) => Promise<Record<string, unknown>>
    screenshot: (input?: Record<string, unknown>) => Promise<Record<string, unknown>>
  }
  HttpReviewProvider: new (options: {
    baseUrl: string
    tokenPath?: string
    fetchImpl?: typeof fetch
  }) => {
    healthz: () => Promise<{ ok: boolean; detail?: string }>
    list: (project?: string) => Promise<Record<string, unknown>[]>
    status: (input: { project?: string; commit: string }) => Promise<Record<string, unknown>>
    jump: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
    screenshot: (input?: Record<string, unknown>) => Promise<Record<string, unknown>>
  }
  TrackedProcessRegistry: new () => {
    register: (id: string, pid: number, kill: () => void) => void
    has: (id: string) => boolean
    count: () => number
    stop: (id?: string) => string[]
  }
  discoverWorkspaceManifest: (
    workspacePath: string,
    trustedRecords: Record<string, string>
  ) => Promise<{
    workspacePath: string
    manifestPath: string
    source: 'delivery' | 'orca-fallback'
    contentHash: string
    trusted: boolean
    projectId: string
    stages: { id: string; kind: string; webPlayUrl?: string }[]
    adapters: { versionStatus?: string; reviewJump?: string }
    webPlayUrl?: string
  } | null>
  approveManifestRecord: (
    records: Record<string, string>,
    workspacePath: string,
    hash: string
  ) => Record<string, string>
}

let providers: ProvidersModule
const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeAll(async () => {
  if (!process.versions.bun) {
    registerPluginWorkerSourceHooks(PLUGIN_ROOT)
  }
  providers = (await import(
    /* @vite-ignore */ pathToFileURL(join(PLUGIN_ROOT, 'src', 'providers.ts')).href
  )) as ProvidersModule
})

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('review-viewer manifest, trust gate, and providers', () => {
  it('validates examples/plugins/review-viewer manifest, declared files, and host calls', async () => {
    const raw = JSON.parse(await readFile(join(PLUGIN_ROOT, 'orca-plugin.json'), 'utf8')) as unknown
    expect(validatePluginFile('orca-plugin.json', raw)).toEqual([])
    const parsed = parsePluginManifest(raw)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) {
      return
    }
    expect(parsed.warnings ?? []).toEqual([])
    expect(await validateDeclaredPluginArtifacts(PLUGIN_ROOT, parsed.manifest)).toEqual({
      ok: true
    })
    expect(await validatePluginHostCalls(PLUGIN_ROOT, parsed.manifest)).toEqual({
      errors: [],
      warnings: []
    })
  })

  it('discovers .delivery/project.json + review_stages.json, falls back to .orca/review-viewer.json, and enforces trust hash', async () => {
    const ws = await makeTempDir('orca-review-ws-')
    await mkdir(join(ws, '.delivery'), { recursive: true })
    await mkdir(join(ws, 'scripts', 'delivery'), { recursive: true })
    await writeFile(join(ws, 'scripts', 'delivery', 'review_jump.py'), 'print("{}")\n', 'utf8')
    await writeFile(
      join(ws, '.delivery', 'project.json'),
      JSON.stringify({
        schema_version: 'delivery-project/v1',
        project_id: 'demoapp',
        engine: 'ue5.8',
        adapters: { review_jump: 'scripts/delivery/review_jump.py' },
        stages_file: '.delivery/review_stages.json'
      })
    )
    await writeFile(
      join(ws, '.delivery', 'review_stages.json'),
      JSON.stringify({ stages: { 'qa-combat': { kind: 'play-stage', description: 'QA room' } } })
    )

    const untrusted = await providers.discoverWorkspaceManifest(ws, {})
    expect(untrusted).not.toBeNull()
    expect(untrusted!.source).toBe('delivery')
    expect(untrusted!.trusted).toBe(false)
    expect(untrusted!.stages).toEqual([
      { id: 'qa-combat', kind: 'play-stage', description: 'QA room' }
    ])

    const tracker = new providers.TrackedProcessRegistry()
    const execRunner = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ status: 'ok', resolved_target: 'qa-combat' }),
      stderr: ''
    })

    const blockedClient = providers.createReviewProviderClient({
      settings: {
        buildsDirs: [],
        httpProviderUrl: '',
        httpTokenPath: '',
        defaultProject: 'demoapp',
        providerMode: 'cli'
      },
      manifests: [untrusted!],
      activeWorkspacePath: ws,
      tracker,
      execRunner
    })

    const refused = await blockedClient.jump({ manifest: untrusted!, stage: 'qa-combat' })
    expect(refused).toMatchObject({ ok: false, status: 'trust_required', code: 'TRUST_REQUIRED' })
    expect(execRunner).not.toHaveBeenCalled()

    const records = providers.approveManifestRecord({}, ws, untrusted!.contentHash)
    const trusted = await providers.discoverWorkspaceManifest(ws, records)
    expect(trusted!.trusted).toBe(true)

    const trustedClient = providers.createReviewProviderClient({
      settings: {
        buildsDirs: [],
        httpProviderUrl: '',
        httpTokenPath: '',
        defaultProject: 'demoapp',
        providerMode: 'cli'
      },
      manifests: [trusted!],
      activeWorkspacePath: ws,
      tracker,
      execRunner
    })

    const okJump = await trustedClient.jump({ manifest: trusted!, stage: 'qa-combat' })
    expect(okJump).toMatchObject({ ok: true, status: 'ok' })
    const expectedAdapterPath = await realpath(join(ws, 'scripts', 'delivery', 'review_jump.py'))
    expect(execRunner).toHaveBeenCalledWith(
      expect.stringMatching(/python/),
      [expectedAdapterPath, '--repo', ws, '--target', 'play-stage:qa-combat', '--json'],
      expect.objectContaining({ cwd: ws })
    )

    // Modifying manifest invalidates previous trust hash.
    await writeFile(
      join(ws, '.delivery', 'project.json'),
      JSON.stringify({ project_id: 'demoapp-v2', engine: 'ue5.8' })
    )
    const modified = await providers.discoverWorkspaceManifest(ws, records)
    expect(modified!.trusted).toBe(false)

    // Fallback to .orca/review-viewer.json when .delivery/project.json is absent.
    const fallbackWs = await makeTempDir('orca-review-fallback-')
    await mkdir(join(fallbackWs, '.orca'), { recursive: true })
    await writeFile(
      join(fallbackWs, '.orca', 'review-viewer.json'),
      JSON.stringify({ project_id: 'godot-d', engine: 'godot4' })
    )
    const fallback = await providers.discoverWorkspaceManifest(fallbackWs, {})
    expect(fallback?.source).toBe('orca-fallback')
    expect(fallback?.projectId).toBe('godot-d')
  })

  it('uses unauthenticated /healthz, Bearer token auth, structured errors, and /screenshot on HTTP provider', async () => {
    const tokenDir = await makeTempDir('orca-review-token-')
    const tokenPath = join(tokenDir, 'token')
    await writeFile(tokenPath, 'secret-token-123\n', 'utf8')

    const calls: { url: string; auth: string | null; method: string }[] = []
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      calls.push({
        url,
        auth: headers.get('Authorization'),
        method: init?.method ?? 'GET'
      })
      if (url.endsWith('/healthz')) {
        return new Response(JSON.stringify({ status: 'ok' }), { status: 200 })
      }
      if (url.includes('/v1/review/builds')) {
        return new Response(
          JSON.stringify({
            builds: [
              {
                id: 'mac-44',
                appName: 'ProjectD',
                project: 'godot-d',
                buildNumber: '44',
                version: '0.4.0',
                commit: 'abc1234',
                safeCommit: 'abc1234',
                badges: [{ name: 'macOS', state: 'success' }],
                webPlayUrl: 'https://preview.example.com/mac-44',
                updatedAt: 1700000000000,
                running: false
              },
              {
                id: 'mac-bad-url',
                appName: 'BadUrl',
                project: 'godot-d',
                buildNumber: '45',
                version: '0.4.0',
                webPlayUrl: 'javascript:alert(1)',
                updatedAt: 1700000000000,
                running: false
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (url.includes('/v1/review/jump')) {
        return new Response(
          JSON.stringify({ code: 'DIRTY_ASSETS', message: 'Editor has unsaved scenes' }),
          { status: 409 }
        )
      }
      if (url.includes('/screenshot?fmt=png')) {
        return new Response(Uint8Array.from([137, 80, 78, 71]), {
          status: 200,
          headers: { 'content-type': 'image/png' }
        })
      }
      return new Response(JSON.stringify({ code: 'BUSY', message: 'Busy' }), { status: 423 })
    }

    const http = new providers.HttpReviewProvider({
      baseUrl: 'http://remote-host.local:9876/',
      tokenPath,
      fetchImpl: fetchMock
    })

    expect(await http.healthz()).toEqual({
      ok: true,
      url: 'http://remote-host.local:9876',
      detail: 'ok'
    })
    expect(calls[0]).toEqual({
      url: 'http://remote-host.local:9876/healthz',
      auth: null,
      method: 'GET'
    })

    const builds = await http.list('godot-d')
    expect(builds).toHaveLength(2)
    expect(builds[0]).toMatchObject({
      id: 'http:mac-44',
      safeCommit: 'abc1234',
      webPlayUrl: 'https://preview.example.com/mac-44',
      badges: [{ name: 'macOS', state: 'success' }]
    })
    expect(builds[1]?.webPlayUrl).toBeUndefined()
    expect(calls[1]?.auth).toBe('Bearer secret-token-123')

    const jumpRes = await http.jump({ project: 'godot-d', stage: 'boss-room' })
    expect(jumpRes).toMatchObject({ ok: false, status: 'blocked', code: 'DIRTY_ASSETS' })

    const shot = await http.screenshot({ project: 'godot-d', stage: 'boss-room', fmt: 'png' })
    expect(shot).toMatchObject({
      ok: true,
      contentType: 'image/png',
      bytesBase64: Buffer.from([137, 80, 78, 71]).toString('base64')
    })
  })

  it('rejects binary launch outside buildsDirs and stops only viewer-tracked processes', async () => {
    const buildsDir = await makeTempDir('orca-review-builds-')
    const outsideDir = await makeTempDir('orca-review-outside-')
    const allowedExe = join(buildsDir, 'Game.exe')
    const outsideExe = join(outsideDir, 'Evil.exe')
    await writeFile(allowedExe, 'stub', 'utf8')
    await writeFile(outsideExe, 'stub', 'utf8')

    const tracker = new providers.TrackedProcessRegistry()
    const killTracked = vi.fn()
    const spawnRunner = vi.fn(() => ({
      pid: 4242,
      killed: false,
      kill: killTracked,
      once: vi.fn(),
      unref: vi.fn()
    }))

    const client = providers.createReviewProviderClient({
      settings: {
        buildsDirs: [buildsDir],
        httpProviderUrl: '',
        httpTokenPath: '',
        defaultProject: 'demoapp',
        providerMode: 'cli'
      },
      manifests: [],
      activeWorkspacePath: null,
      tracker,
      spawnRunner
    })

    const blocked = await client.launch({
      id: `cli:${outsideExe}`,
      appName: 'Evil',
      projectId: 'demoapp',
      buildNumber: '1',
      version: '1.0',
      binaryPath: outsideExe,
      provider: 'cli',
      updatedAt: 1_700_000_000_000,
      running: false,
      trackedByViewer: false
    })
    expect(blocked).toMatchObject({ ok: false, status: 'blocked', code: 'INVALID_TARGET' })
    expect(spawnRunner).not.toHaveBeenCalled()

    const launched = await client.launch({
      id: `cli:${allowedExe}`,
      appName: 'Game',
      projectId: 'demoapp',
      buildNumber: '2',
      version: '1.0',
      binaryPath: allowedExe,
      provider: 'cli',
      updatedAt: 1_700_000_000_001,
      running: false,
      trackedByViewer: false
    })
    expect(launched).toMatchObject({ ok: true, status: 'running' })
    expect(tracker.count()).toBe(1)

    // Spy on process.kill so we don't kill a real arbitrary PID 4242 while confirming ONLY tracked PID is targeted.
    const processKill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    const stopped = await client.stop()
    expect(stopped).toMatchObject({ ok: true, status: 'ok' })
    expect(processKill).toHaveBeenCalledWith(4242)
    expect(tracker.count()).toBe(0)
    processKill.mockRestore()
  })

  it('runs real worker.ts trust-then-execute flow through PluginWorkerRuntime', async () => {
    const ws = await makeTempDir('orca-review-worker-')
    await mkdir(join(ws, '.delivery'), { recursive: true })
    await writeFile(
      join(ws, '.delivery', 'project.json'),
      JSON.stringify({ project_id: 'demoapp', engine: 'ue5.8' })
    )

    const storage = new Map<string, unknown>()
    const sent: PluginEnvelope[] = []
    const runtime = createPluginWorkerRuntime({
      send: (msg) => {
        sent.push(msg)
        if (msg.kind === 'req') {
          if (msg.method === 'settings.get') {
            void runtime.handleMessage(pluginResult(msg.id, { settings: {} }))
          } else if (msg.method === 'storage.get') {
            const key = (msg.params as { key: string }).key
            void runtime.handleMessage(pluginResult(msg.id, { value: storage.get(key) ?? null }))
          } else if (msg.method === 'storage.set') {
            const { key, value } = msg.params as { key: string; value: unknown }
            storage.set(key, value)
            void runtime.handleMessage(pluginResult(msg.id, { ok: true }))
          } else if (msg.method === 'workspace.readContext') {
            void runtime.handleMessage(pluginResult(msg.id, null))
          } else if (msg.method === 'workspace.list') {
            void runtime.handleMessage(
              pluginResult(msg.id, {
                workspaces: [
                  {
                    id: 'w1',
                    kind: 'worktree',
                    name: 'DemoApp',
                    path: ws,
                    branch: 'main',
                    hostId: 'local'
                  }
                ],
                truncated: false
              })
            )
          }
        }
      },
      prepareModuleLoading: (root) => {
        if (!process.versions.bun) {
          registerPluginWorkerSourceHooks(root)
        }
      },
      exit: () => {}
    })

    await runtime.handleMessage(
      pluginEvent(WORKER_EVENTS.init, {
        pluginId: 'local.review-viewer',
        pluginRoot: PLUGIN_ROOT,
        mainEntry: 'src/worker.ts',
        grantedCapabilities: ['workspace:read', 'storage:own', 'settings:own', 'notifications:show']
      })
    )

    await runtime.handleMessage(
      pluginRequest(10, WORKER_METHODS.invokeCommand, {
        commandId: 'review-viewer.handleLink',
        args: {
          uri: 'orca-review://jump?project=demoapp&stage=qa-combat',
          verb: 'jump',
          params: { project: 'demoapp', stage: 'qa-combat' },
          project: 'demoapp',
          stage: 'qa-combat'
        }
      })
    )

    const linkResponse = sent.find((m) => m.kind === 'res' && m.id === 10)
    expect(linkResponse).toMatchObject({
      kind: 'res',
      result: { ok: false, status: 'trust_required', code: 'TRUST_REQUIRED' }
    })

    await runtime.handleMessage(
      pluginRequest(11, WORKER_METHODS.panelRequest, {
        name: 'review-viewer.approveManifest',
        input: { workspacePath: ws },
        panel: { id: 'p1', surface: 'panel', contributionId: 'review-viewer' }
      })
    )

    const approveResponse = sent.find((m) => m.kind === 'res' && m.id === 11)
    expect(approveResponse).toMatchObject({
      kind: 'res',
      result: {
        manifests: [{ workspacePath: ws, trusted: true }]
      }
    })
  })

  it('discovers and opens http(s) webPlayUrl artifacts and open-url stages while blocking unsafe schemes', async () => {
    const ws = await makeTempDir('orca-review-web-')
    await mkdir(join(ws, '.delivery'), { recursive: true })
    await writeFile(
      join(ws, '.delivery', 'project.json'),
      JSON.stringify({
        schema_version: 'delivery-project/v1',
        project_id: 'demoapp',
        engine: 'ue5.8',
        web_play_url: 'https://pixel.example.com/play',
        stages_file: '.delivery/review_stages.json'
      })
    )
    await writeFile(
      join(ws, '.delivery', 'review_stages.json'),
      JSON.stringify({
        stages: {
          'pixel-streaming': { kind: 'open-url', web_play_url: 'https://pixel.example.com/stage' },
          unsafe: { kind: 'open-url', web_play_url: 'javascript:alert(1)' }
        }
      })
    )

    const discovered = await providers.discoverWorkspaceManifest(ws, {})
    expect(discovered?.webPlayUrl).toBe('https://pixel.example.com/play')
    expect(discovered?.stages).toEqual([
      {
        id: 'pixel-streaming',
        kind: 'open-url',
        webPlayUrl: 'https://pixel.example.com/stage'
      },
      { id: 'unsafe', kind: 'open-url' }
    ])

    const unsafeManifestWs = await makeTempDir('orca-review-web-unsafe-')
    await mkdir(join(unsafeManifestWs, '.delivery'), { recursive: true })
    await writeFile(
      join(unsafeManifestWs, '.delivery', 'project.json'),
      JSON.stringify({ project_id: 'bad', engine: 'ue5.8', web_play_url: 'file:///etc/passwd' })
    )
    const unsafeManifest = await providers.discoverWorkspaceManifest(unsafeManifestWs, {})
    expect(unsafeManifest?.webPlayUrl).toBeUndefined()

    const approved = providers.approveManifestRecord({}, ws, discovered!.contentHash)
    const trusted = await providers.discoverWorkspaceManifest(ws, approved)
    const execRunner = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    const tracker = new providers.TrackedProcessRegistry()
    const client = providers.createReviewProviderClient({
      settings: {
        buildsDirs: [],
        httpProviderUrl: '',
        httpTokenPath: '',
        defaultProject: 'demoapp',
        providerMode: 'cli'
      },
      manifests: [trusted!],
      activeWorkspacePath: ws,
      tracker,
      execRunner
    })

    const listed = await client.list()
    const webBuild = listed.builds.find((b) => b.provider === 'web')
    expect(webBuild).toMatchObject({
      id: 'web:demoapp',
      webPlayUrl: 'https://pixel.example.com/play'
    })

    const launchRes = await client.launch(webBuild!)
    expect(launchRes).toMatchObject({
      ok: true,
      status: 'ok',
      webPlayUrl: 'https://pixel.example.com/play'
    })
    expect(execRunner).toHaveBeenCalledWith(
      expect.any(String),
      ['https://pixel.example.com/play'],
      expect.objectContaining({ timeoutMs: 10_000 })
    )

    const jumpRes = await client.jump({ manifest: trusted!, stage: 'pixel-streaming' })
    expect(jumpRes).toMatchObject({
      ok: true,
      status: 'ok',
      stageId: 'pixel-streaming',
      webPlayUrl: 'https://pixel.example.com/stage'
    })

    execRunner.mockClear()
    expect(await client.openUrl('javascript:alert(1)')).toMatchObject({
      ok: false,
      status: 'blocked',
      code: 'INVALID_TARGET'
    })
    expect(await client.openUrl('file:///C:/Windows/System32/calc.exe')).toMatchObject({
      ok: false,
      status: 'blocked',
      code: 'INVALID_TARGET'
    })
    expect(execRunner).not.toHaveBeenCalled()
  })
})
