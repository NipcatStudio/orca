import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  asJsonRecord,
  mapProviderErrorCode,
  normalizeWebPlayUrl,
  parseCommitBadges,
  parseRuntimeFreshness
} from './badge-parsing'
import type {
  CommitBadge,
  ProviderErrorCode,
  ReviewActionFeedback,
  ReviewBuildEntry,
  ReviewProviderHealth,
  RuntimeFreshnessState
} from './protocol'

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export function resolveHttpTokenPath(configuredPath?: string): string {
  const trimmed = configuredPath?.trim()
  if (trimmed) {
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
      return join(homedir(), trimmed.slice(2))
    }
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
    return trimmed.replaceAll('%LOCALAPPDATA%', localAppData)
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
    return join(localAppData, 'orca-unreal-connector', 'token')
  }
  return join(homedir(), '.config', 'orca-unreal-connector', 'token')
}

export async function readBearerToken(tokenPath: string): Promise<string | null> {
  try {
    const token = (await readFile(tokenPath, 'utf8')).trim()
    return token || null
  } catch {
    return null
  }
}

export function normalizeHttpBaseUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null
    }
    return url.toString().replace(/\/+$/, '')
  } catch {
    return null
  }
}

export class HttpReviewProvider {
  readonly baseUrl: string
  private readonly tokenPath: string
  private readonly fetchImpl: FetchLike

  constructor(options: { baseUrl: string; tokenPath?: string; fetchImpl?: FetchLike }) {
    const normalized = normalizeHttpBaseUrl(options.baseUrl)
    if (!normalized) {
      throw new Error(`Invalid HTTP provider URL: ${options.baseUrl}`)
    }
    this.baseUrl = normalized
    this.tokenPath = resolveHttpTokenPath(options.tokenPath)
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  /** Unauthenticated health probe per Sun Wiki / PlatformAgent convention (`GET /healthz`). */
  async healthz(): Promise<ReviewProviderHealth> {
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/healthz`, { method: 'GET' })
      if (!response.ok) {
        return { ok: false, url: this.baseUrl, detail: `HTTP ${response.status} from /healthz` }
      }
      const data = asJsonRecord(await response.json().catch(() => null))
      const detail =
        typeof data?.status === 'string'
          ? data.status
          : typeof data?.detail === 'string'
            ? data.detail
            : 'healthy'
      return { ok: true, url: this.baseUrl, detail }
    } catch (error) {
      return {
        ok: false,
        url: this.baseUrl,
        detail: error instanceof Error ? error.message : String(error)
      }
    }
  }

  private async requestJson(
    path: string,
    init: { method: 'GET' | 'POST'; body?: unknown }
  ): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }> {
    const token = await readBearerToken(this.tokenPath)
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    }
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init.method,
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {})
    })
    const raw = await response.json().catch(() => null)
    return { ok: response.ok, status: response.status, data: asJsonRecord(raw) }
  }

  async list(project?: string): Promise<ReviewBuildEntry[]> {
    const query = project ? `?${new URLSearchParams({ project }).toString()}` : ''
    const res = await this.requestJson(`/v1/review/builds${query}`, { method: 'GET' })
    if (!res.ok || !res.data || !Array.isArray(res.data.builds)) {
      return []
    }
    const builds: ReviewBuildEntry[] = []
    for (const item of res.data.builds) {
      const obj = asJsonRecord(item)
      if (!obj || typeof obj.id !== 'string') {
        continue
      }
      const badges = parseCommitBadges(obj.badges)
      const webPlayUrl = normalizeWebPlayUrl(
        obj.webPlayUrl ?? obj.web_play_url ?? obj.previewUrl ?? obj.preview_url
      )
      builds.push({
        id: `http:${obj.id}`,
        appName: typeof obj.appName === 'string' ? obj.appName : obj.id,
        projectId: typeof obj.project === 'string' ? obj.project : (project ?? 'remote'),
        buildNumber:
          typeof obj.buildNumber === 'string' ? obj.buildNumber : String(obj.build ?? '0'),
        version: typeof obj.version === 'string' ? obj.version : 'remote',
        ...(typeof obj.commit === 'string' ? { commit: obj.commit } : {}),
        ...(typeof obj.branch === 'string' ? { branch: obj.branch } : {}),
        ...(typeof obj.safeCommit === 'string' ? { safeCommit: obj.safeCommit } : {}),
        ...(badges ? { badges } : {}),
        updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : Date.now(),
        ...(typeof obj.folderPath === 'string' ? { folderPath: obj.folderPath } : {}),
        ...(webPlayUrl ? { webPlayUrl } : {}),
        provider: 'http',
        running: obj.running === true,
        trackedByViewer: obj.tracked === true
      })
    }
    return builds
  }

  async status(input: { project?: string; commit: string }): Promise<{
    ok: boolean
    runtimeFreshness?: RuntimeFreshnessState
    safeCommit?: string
    badges?: CommitBadge[]
    code?: ProviderErrorCode
    detail?: string
  }> {
    const params = new URLSearchParams({ commit: input.commit })
    if (input.project) {
      params.set('project', input.project)
    }
    const res = await this.requestJson(`/v1/review/status?${params.toString()}`, { method: 'GET' })
    if (!res.ok) {
      return {
        ok: false,
        code: mapProviderErrorCode(res.data?.code ?? res.data?.reason_code, res.status),
        detail: typeof res.data?.message === 'string' ? res.data.message : `HTTP ${res.status}`
      }
    }
    const badges = parseCommitBadges(res.data?.badges)
    return {
      ok: true,
      runtimeFreshness: parseRuntimeFreshness(res.data?.editor_state ?? res.data?.runtimeFreshness),
      ...(typeof res.data?.safeCommit === 'string' ? { safeCommit: res.data.safeCommit } : {}),
      ...(badges ? { badges } : {}),
      ...(typeof res.data?.detail === 'string' ? { detail: res.data.detail } : {})
    }
  }

  async launch(input: {
    project?: string
    buildId: string
    app?: string
    commit?: string
  }): Promise<ReviewActionFeedback> {
    const res = await this.requestJson('/v1/review/launch', {
      method: 'POST',
      body: { ...input, buildId: input.buildId.replace(/^http:/, '') }
    })
    return this.toFeedback(
      res,
      `Launched ${input.app ?? input.buildId} on HTTP provider.`,
      input.buildId
    )
  }

  async stop(input: { project?: string; buildId?: string }): Promise<ReviewActionFeedback> {
    const res = await this.requestJson('/v1/review/stop', {
      method: 'POST',
      body: {
        ...(input.project ? { project: input.project } : {}),
        ...(input.buildId ? { buildId: input.buildId.replace(/^http:/, '') } : {})
      }
    })
    return this.toFeedback(res, 'Stopped viewer-managed process on HTTP provider.', input.buildId)
  }

  async jump(input: {
    project?: string
    uri?: string
    stage?: string
    target?: string
    commit?: string
  }): Promise<ReviewActionFeedback> {
    const res = await this.requestJson('/v1/review/jump', { method: 'POST', body: input })
    return this.toFeedback(
      res,
      `Jumped to ${input.stage ?? input.target ?? input.uri ?? 'target'} via HTTP provider.`,
      undefined,
      input.stage
    )
  }

  /** Reserved optional Phase 2 capability: instant preview capture (`GET /screenshot?fmt=png`). */
  async screenshot(input?: {
    project?: string
    stage?: string
    fmt?: 'png' | 'jpeg'
  }): Promise<
    | { ok: true; contentType: string; bytesBase64: string }
    | { ok: false; code: ProviderErrorCode; message: string }
  > {
    const params = new URLSearchParams({ fmt: input?.fmt ?? 'png' })
    if (input?.project) {
      params.set('project', input.project)
    }
    if (input?.stage) {
      params.set('stage', input.stage)
    }
    const token = await readBearerToken(this.tokenPath)
    const response = await this.fetchImpl(`${this.baseUrl}/screenshot?${params.toString()}`, {
      method: 'GET',
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    })
    if (!response.ok) {
      const errData = asJsonRecord(await response.json().catch(() => null))
      return {
        ok: false,
        code: mapProviderErrorCode(errData?.code ?? errData?.reason_code, response.status),
        message: typeof errData?.message === 'string' ? errData.message : `HTTP ${response.status}`
      }
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    return {
      ok: true,
      contentType: response.headers.get('content-type') ?? 'image/png',
      bytesBase64: buffer.toString('base64')
    }
  }

  private toFeedback(
    res: { ok: boolean; status: number; data: Record<string, unknown> | null },
    okFallback: string,
    buildId?: string,
    stageId?: string
  ): ReviewActionFeedback {
    const message =
      typeof res.data?.message === 'string'
        ? res.data.message
        : res.ok
          ? okFallback
          : `HTTP provider returned ${res.status}`
    if (res.ok) {
      return {
        ok: true,
        status: 'ok',
        message,
        timestamp: Date.now(),
        ...(buildId ? { buildId } : {}),
        ...(stageId ? { stageId } : {})
      }
    }
    const code = mapProviderErrorCode(res.data?.code ?? res.data?.reason_code, res.status)
    return {
      ok: false,
      status:
        code === 'BUSY' ||
        code === 'VERSION_MISMATCH' ||
        code === 'DIRTY_ASSETS' ||
        code === 'OFFLINE'
          ? 'blocked'
          : 'error',
      code,
      message,
      timestamp: Date.now(),
      ...(buildId ? { buildId } : {}),
      ...(stageId ? { stageId } : {})
    }
  }
}
