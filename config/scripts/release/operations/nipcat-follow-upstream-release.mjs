#!/usr/bin/env node

import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const API_VERSION = '2022-11-28'
const UPSTREAM_STABLE_TAG_RE = /^v([0-9]+)\.([0-9]+)\.([0-9]+)$/
const NIPCAT_TAG_RE = /^v([0-9]+)\.([0-9]+)\.([0-9]+)-nipcat\.([0-9]+)$/
const DEFAULT_UPSTREAM_REPO = 'stablyai/orca'
const DEFAULT_CUSTOM_TRUNK = 'WAIXv/orca-integrated-cow-nav'

export function parseUpstreamStableTag(tag) {
  if (typeof tag !== 'string') {
    return null
  }
  const match = UPSTREAM_STABLE_TAG_RE.exec(tag.trim())
  if (!match) {
    return null
  }
  return {
    tag: match[0],
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3])
  }
}

export function compareStableSemver(left, right) {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch
}

export function selectLatestUpstreamStableTag(releases) {
  if (!Array.isArray(releases)) {
    return null
  }
  const candidates = releases
    .filter((entry) => entry && entry.draft !== true && entry.prerelease !== true)
    .map((entry) => parseUpstreamStableTag(entry.tag_name ?? entry.tagName ?? ''))
    .filter(Boolean)
    .sort(compareStableSemver)
  return candidates.at(-1)?.tag ?? null
}

export function parseNipcatReleaseTag(tag) {
  if (typeof tag !== 'string') {
    return null
  }
  const match = NIPCAT_TAG_RE.exec(tag.trim())
  if (!match) {
    return null
  }
  return {
    tag: match[0],
    upstreamTag: `v${match[1]}.${match[2]}.${match[3]}`,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    nipcatRev: Number(match[4])
  }
}

export function planNipcatUpstreamFollow({
  upstreamReleases,
  existingNipcatTags,
  requestedUpstreamTag = '',
  forceRebuild = false
}) {
  const trimmedRequest = requestedUpstreamTag.trim()
  if (trimmedRequest && !parseUpstreamStableTag(trimmedRequest)) {
    throw new Error(
      `Invalid requested upstream tag '${trimmedRequest}'; expected desktop stable tag vX.Y.Z.`
    )
  }
  const upstreamTag = trimmedRequest || selectLatestUpstreamStableTag(upstreamReleases)
  if (!upstreamTag) {
    return { action: 'skip', reason: 'no-upstream-stable-release', upstreamTag: null }
  }

  const matchingRevs = (existingNipcatTags ?? [])
    .map(parseNipcatReleaseTag)
    .filter((entry) => entry && entry.upstreamTag === upstreamTag)
    .sort((a, b) => a.nipcatRev - b.nipcatRev)

  const highest = matchingRevs.at(-1) ?? null
  if (highest && !forceRebuild) {
    return {
      action: 'skip',
      reason: 'already-released',
      upstreamTag,
      nipcatTag: highest.tag
    }
  }

  const nextRev = highest ? highest.nipcatRev + 1 : 1
  const nipcatTag = `${upstreamTag}-nipcat.${nextRev}`
  return {
    action: 'release',
    upstreamTag,
    nipcatTag,
    nipcatVersion: nipcatTag.slice(1)
  }
}

function runGit(args, options = {}) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options
  }).trim()
}

function tryGitSuccess(args) {
  try {
    execFileSync('git', args, { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function writeGitHubOutputs(entries) {
  const outPath = process.env.GITHUB_OUTPUT
  if (!outPath) {
    return
  }
  const lines = Object.entries(entries).map(([key, value]) => `${key}=${String(value ?? '')}`)
  appendFileSync(outPath, `${lines.join('\n')}\n`, 'utf8')
}

async function githubRequest(url, token, init = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': API_VERSION,
    ...init.headers
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch(url, { ...init, headers })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`GitHub API ${res.status} on ${url}: ${body.slice(0, 300)}`)
  }
  return res.json()
}

async function reportMergeConflictIssue({
  targetRepo,
  token,
  upstreamRepo,
  upstreamTag,
  nipcatTag,
  targetBranch,
  conflictedFiles
}) {
  if (!token || !targetRepo) {
    return
  }
  const title = `[Upstream Release Sync Conflict] ${upstreamTag} -> ${targetBranch}`
  const body = [
    `Automated merge of official upstream release [\`${upstreamTag}\`](https://github.com/${upstreamRepo}/releases/tag/${upstreamTag}) into \`${targetBranch}\` encountered merge conflicts and was safely aborted.`,
    '',
    '### Conflicted Files',
    ...(conflictedFiles.length > 0
      ? conflictedFiles.map((file) => `- \`${file}\``)
      : ['- (inspect locally via `git status`)']),
    '',
    '### Manual Resolution Steps',
    '```bash',
    `git fetch origin ${targetBranch}`,
    `git checkout -B ${targetBranch} origin/${targetBranch}`,
    `git fetch --no-tags https://github.com/${upstreamRepo}.git refs/tags/${upstreamTag}`,
    'git merge FETCH_HEAD',
    '# Resolve conflicts, run pnpm check:changed, commit, then push and tag:',
    `git push origin ${targetBranch}`,
    `git tag -a ${nipcatTag} -m "Nipcat release ${nipcatTag} (following upstream ${upstreamTag})"`,
    `git push origin refs/tags/${nipcatTag}`,
    '```'
  ].join('\n')

  const openIssues = await githubRequest(
    `https://api.github.com/repos/${targetRepo}/issues?state=open&per_page=50`,
    token
  )
  const existing = Array.isArray(openIssues)
    ? openIssues.find((issue) => issue && issue.title === title)
    : null

  if (existing?.number) {
    await githubRequest(
      `https://api.github.com/repos/${targetRepo}/issues/${existing.number}`,
      token,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body })
      }
    )
    console.error(`Updated conflict issue #${existing.number} for ${upstreamTag}.`)
    return
  }

  const created = await githubRequest(`https://api.github.com/repos/${targetRepo}/issues`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, body })
  })
  console.error(`Opened conflict issue #${created?.number ?? '?'} for ${upstreamTag}.`)
}

function resolveTargetBranch() {
  const explicit = (
    process.env.NIPCAT_TARGET_BRANCH ??
    process.env.NIPCAT_TRUNK_BRANCH ??
    ''
  ).trim()
  if (explicit) {
    return explicit
  }
  if (
    tryGitSuccess([
      'show-ref',
      '--verify',
      '--quiet',
      `refs/remotes/origin/${DEFAULT_CUSTOM_TRUNK}`
    ])
  ) {
    return DEFAULT_CUSTOM_TRUNK
  }
  const current = runGit(['rev-parse', '--abbrev-ref', 'HEAD'])
  return current && current !== 'HEAD' ? current : 'main'
}

async function main() {
  const token = (process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '').trim()
  const upstreamRepo = (process.env.ORCA_UPSTREAM_REPO ?? DEFAULT_UPSTREAM_REPO).trim()
  const targetRepo = (process.env.GITHUB_REPOSITORY ?? 'NipcatStudio/orca').trim()
  const requestedUpstreamTag = (process.env.INPUT_UPSTREAM_TAG ?? '').trim()
  const forceRebuild = (process.env.INPUT_FORCE_REBUILD ?? '').trim() === 'true'

  const upstreamReleases = await githubRequest(
    `https://api.github.com/repos/${upstreamRepo}/releases?per_page=50`,
    token
  )

  const gitTags = runGit(['tag', '--list', 'v*-nipcat.*'])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const targetReleases = token
    ? await githubRequest(
        `https://api.github.com/repos/${targetRepo}/releases?per_page=100`,
        token
      ).catch(() => [])
    : []
  const releaseTags = Array.isArray(targetReleases)
    ? targetReleases
        .filter((entry) => entry && entry.draft !== true && typeof entry.tag_name === 'string')
        .map((entry) => entry.tag_name)
    : []

  const existingNipcatTags = [...new Set([...gitTags, ...releaseTags])]
  const plan = planNipcatUpstreamFollow({
    upstreamReleases,
    existingNipcatTags,
    requestedUpstreamTag,
    forceRebuild
  })

  if (plan.action === 'skip') {
    console.log(
      `[follow-upstream] Skipping build (${plan.reason}): upstream=${plan.upstreamTag ?? 'none'} existing=${plan.nipcatTag ?? 'none'}`
    )
    writeGitHubOutputs({
      should_build: 'false',
      upstream_tag: plan.upstreamTag ?? '',
      tag: plan.nipcatTag ?? '',
      version: '',
      commit_sha: ''
    })
    return
  }

  const targetBranch = resolveTargetBranch()
  console.log(
    `[follow-upstream] Preparing ${plan.nipcatTag} from upstream ${plan.upstreamTag} on branch ${targetBranch}`
  )

  runGit(['config', 'user.name', 'github-actions[bot]'])
  runGit(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'])
  runGit(['fetch', 'origin', targetBranch])
  runGit(['checkout', '-B', targetBranch, `origin/${targetBranch}`])
  runGit([
    'fetch',
    '--no-tags',
    `https://github.com/${upstreamRepo}.git`,
    `refs/tags/${plan.upstreamTag}:refs/remotes/upstream-release/${plan.upstreamTag}`
  ])

  const upstreamRef = `refs/remotes/upstream-release/${plan.upstreamTag}`
  const alreadyMerged = tryGitSuccess(['merge-base', '--is-ancestor', upstreamRef, 'HEAD'])
  if (!alreadyMerged) {
    try {
      runGit([
        'merge',
        '--no-edit',
        upstreamRef,
        '-m',
        `chore(sync): merge upstream official release ${plan.upstreamTag}`
      ])
    } catch {
      const conflictedFiles = runGit(['diff', '--name-only', '--diff-filter=U'])
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
      tryGitSuccess(['merge', '--abort'])
      await reportMergeConflictIssue({
        targetRepo,
        token,
        upstreamRepo,
        upstreamTag: plan.upstreamTag,
        nipcatTag: plan.nipcatTag,
        targetBranch,
        conflictedFiles
      })
      writeGitHubOutputs({ should_build: 'false' })
      throw new Error(
        `Merge conflict while merging upstream ${plan.upstreamTag} into ${targetBranch}; opened/updated alert issue.`
      )
    }
  }

  const headSha = runGit(['rev-parse', 'HEAD'])
  runGit([
    'tag',
    '-a',
    '-f',
    plan.nipcatTag,
    headSha,
    '-m',
    `Nipcat release ${plan.nipcatTag} (following upstream ${plan.upstreamTag})`
  ])
  runGit(['push', 'origin', `HEAD:refs/heads/${targetBranch}`, `refs/tags/${plan.nipcatTag}`])

  console.log(
    `[follow-upstream] Pushed ${targetBranch} (${headSha}) and tag ${plan.nipcatTag}; triggering dual-platform release build.`
  )
  writeGitHubOutputs({
    should_build: 'true',
    upstream_tag: plan.upstreamTag,
    tag: plan.nipcatTag,
    version: plan.nipcatVersion,
    commit_sha: headSha,
    target_branch: targetBranch
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
