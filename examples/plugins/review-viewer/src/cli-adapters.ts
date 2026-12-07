import { execFile } from 'node:child_process'
import { mapProviderErrorCode, normalizeWebPlayUrl, parseRuntimeFreshness } from './badge-parsing'
import { resolveContainedWorkspacePath } from './manifest-trust'
import type { ReviewActionFeedback, ReviewManifestSummary, RuntimeFreshnessState } from './protocol'

export type ExecFileOutcome = {
  code: number
  stdout: string
  stderr: string
}

export type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: { cwd: string; timeoutMs: number }
) => Promise<ExecFileOutcome>

const SHELL_META_RE = /[;|&$`<>!\r\n\0]|\$\(|\$\{/

export function isSafeCliToken(value: string, allowLeadingDash = false): boolean {
  if (!value || SHELL_META_RE.test(value)) {
    return false
  }
  if (value.replaceAll('\\', '/').split('/').includes('..')) {
    return false
  }
  return allowLeadingDash || !value.startsWith('-')
}

export function defaultExecFileRunner(
  file: string,
  args: readonly string[],
  options: { cwd: string; timeoutMs: number }
): Promise<ExecFileOutcome> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        cwd: options.cwd,
        shell: false,
        windowsHide: true,
        timeout: options.timeoutMs,
        maxBuffer: 8 * 1024 * 1024
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
          return
        }
        const rawCode = (error as { code?: unknown }).code
        resolve({
          code: typeof rawCode === 'number' ? rawCode : 1,
          stdout: stdout ?? '',
          stderr: stderr ?? error.message
        })
      }
    )
  })
}

function pythonCandidates(): string[] {
  return process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']
}

async function runPythonScript(
  scriptPath: string,
  args: readonly string[],
  cwd: string,
  runner: ExecFileRunner
): Promise<ExecFileOutcome> {
  let last: ExecFileOutcome = { code: 1, stdout: '', stderr: 'python runtime not found' }
  for (const pythonBin of pythonCandidates()) {
    const res = await runner(pythonBin, [scriptPath, ...args], { cwd, timeoutMs: 25_000 })
    last = res
    if (res.stdout.trim() || !/not found|ENOENT/i.test(res.stderr)) {
      return res
    }
  }
  return last
}

export async function runVersionStatusAdapter(
  manifest: ReviewManifestSummary,
  commit: string,
  runner: ExecFileRunner = defaultExecFileRunner
): Promise<{ ok: boolean; runtimeFreshness?: RuntimeFreshnessState; detail?: string }> {
  if (!manifest.trusted) {
    return { ok: false, detail: 'Manifest requires explicit user trust approval.' }
  }
  if (!manifest.adapters.versionStatus || !isSafeCliToken(commit)) {
    return { ok: false, detail: 'Version status adapter unavailable or invalid commit.' }
  }
  const containedAdapter = await resolveContainedWorkspacePath(
    manifest.workspacePath,
    manifest.adapters.versionStatus
  )
  if (!containedAdapter) {
    return { ok: false, detail: 'Version status adapter escapes workspace root.' }
  }
  const res = await runPythonScript(
    containedAdapter,
    ['--repo', manifest.workspacePath, '--commit', commit, '--editor-check', '--json'],
    manifest.workspacePath,
    runner
  )
  try {
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>
    return {
      ok: res.code === 0,
      runtimeFreshness: parseRuntimeFreshness(parsed.editor_state),
      detail: typeof parsed.summary_badge === 'string' ? parsed.summary_badge : undefined
    }
  } catch {
    return { ok: false, detail: res.stderr.trim() || 'Invalid version_status output.' }
  }
}

export async function runReviewJumpAdapter(
  manifest: ReviewManifestSummary,
  options: { targetOrUri: string; commit?: string; isUri?: boolean },
  runner: ExecFileRunner = defaultExecFileRunner
): Promise<ReviewActionFeedback> {
  if (!manifest.trusted) {
    return {
      ok: false,
      status: 'trust_required',
      code: 'TRUST_REQUIRED',
      message: `Trust approval required for ${manifest.projectId} manifest before running jump.`,
      timestamp: Date.now(),
      workspacePath: manifest.workspacePath
    }
  }
  if (!manifest.adapters.reviewJump) {
    return {
      ok: false,
      status: 'error',
      code: 'INVALID_TARGET',
      message: `Manifest for ${manifest.projectId} defines no review_jump adapter.`,
      timestamp: Date.now(),
      workspacePath: manifest.workspacePath
    }
  }
  const containedAdapter = await resolveContainedWorkspacePath(
    manifest.workspacePath,
    manifest.adapters.reviewJump
  )
  if (!containedAdapter) {
    return {
      ok: false,
      status: 'blocked',
      code: 'INVALID_TARGET',
      message: 'Refused review_jump adapter outside workspace root.',
      timestamp: Date.now(),
      workspacePath: manifest.workspacePath
    }
  }
  if (!isSafeCliToken(options.targetOrUri) || (options.commit && !isSafeCliToken(options.commit))) {
    return {
      ok: false,
      status: 'blocked',
      code: 'INVALID_TARGET',
      message: 'Rejected unsafe jump arguments.',
      timestamp: Date.now(),
      workspacePath: manifest.workspacePath
    }
  }
  const args = [
    '--repo',
    manifest.workspacePath,
    options.isUri ? '--uri' : '--target',
    options.targetOrUri,
    ...(options.commit ? ['--commit', options.commit] : []),
    '--json'
  ]
  const res = await runPythonScript(containedAdapter, args, manifest.workspacePath, runner)
  try {
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>
    const ok = res.code === 0
    const errors = Array.isArray(parsed.errors)
      ? parsed.errors.filter((entry): entry is string => typeof entry === 'string')
      : []
    const code = ok ? undefined : mapProviderErrorCode(parsed.reason_code)
    return {
      ok,
      status: ok
        ? 'ok'
        : code === 'OFFLINE' ||
            code === 'BUSY' ||
            code === 'DIRTY_ASSETS' ||
            code === 'VERSION_MISMATCH'
          ? 'blocked'
          : 'error',
      ...(code ? { code } : {}),
      message:
        errors.join('; ') ||
        (typeof parsed.error === 'string' ? parsed.error : '') ||
        (ok
          ? `Jumped to ${String(parsed.resolved_target ?? options.targetOrUri)}.`
          : `Jump failed (${String(parsed.reason_code ?? 'UNKNOWN')}).`),
      timestamp: Date.now(),
      workspacePath: manifest.workspacePath
    }
  } catch {
    return {
      ok: false,
      status: 'error',
      code: 'UNKNOWN',
      message: res.stderr.trim() || 'review_jump adapter returned invalid JSON.',
      timestamp: Date.now(),
      workspacePath: manifest.workspacePath
    }
  }
}

export async function openExternalUrl(
  rawUrl: string,
  runner: ExecFileRunner = defaultExecFileRunner
): Promise<ReviewActionFeedback> {
  const safeUrl = normalizeWebPlayUrl(rawUrl)
  if (!safeUrl) {
    return {
      ok: false,
      status: 'blocked',
      code: 'INVALID_TARGET',
      message: 'Refused non-http(s) web preview URL.',
      timestamp: Date.now()
    }
  }
  const program =
    process.platform === 'win32'
      ? 'explorer.exe'
      : process.platform === 'darwin'
        ? 'open'
        : 'xdg-open'
  const res = await runner(program, [safeUrl], { cwd: process.cwd(), timeoutMs: 10_000 })
  const ok = res.code === 0 || process.platform === 'win32'
  return {
    ok,
    status: ok ? 'ok' : 'error',
    message: ok
      ? `Opened web preview ${safeUrl}.`
      : res.stderr.trim() || 'Failed to open web preview URL.',
    timestamp: Date.now(),
    webPlayUrl: safeUrl
  }
}
