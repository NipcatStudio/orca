import { privateData } from './nipcat-privacy-gate.mjs'
import { customCommits, git, upstreamBaseline } from './nipcat-sync-replay.mjs'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const start = '<!-- nipcat-downloads:start -->'
const end = '<!-- nipcat-downloads:end -->'
const downloads = /<!-- nipcat-downloads:start -->[\s\S]*?<!-- nipcat-downloads:end -->/
const boilerplate =
  /^(?:(?:由\s*NipcatStudio\/orca\s*|本次)?(?:自动)?构建发布|正在核对发布产物|## Orca .*更新说明|### 下载与(?:安装|更新)|上游.*Full Changelog)|^(?:[-*]\s*)?\**(?:Windows|macOS).*(?:已就绪|待补跑|下载 `orca-)/i

function hasChanges(notes) {
  return notes
    .replace(downloads, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split(/\r?\n/)
    .some((line) => {
      const text = line.trim()
      return (
        !boilerplate.test(text) &&
        !/^(?:#|[-* ]*(?:已就绪|待补跑|下载与安装|上游基线)|.*Full Changelog)/i.test(text) &&
        /\p{L}{2}/u.test(text)
      )
    })
}

export function validate(notes) {
  if (privateData(notes)) {
    throw new Error('Release notes contain private data or an internal ticket number.')
  }
  if (!hasChanges(notes)) {
    throw new Error('Missing release highlights or changes. Supply release_notes.')
  }
}

function fromCommits(subjects) {
  const groups = { '✨ 新增': [], '⚡ 优化': [], '🐛 修复': [] }
  for (const subject of subjects) {
    const clean = subject.replace(/[(（【[]?item\s*#\s*\d+[)）】\]]?/gi, '').trim()
    const match = /^(feat|fix|perf|refactor|style|ui|build|ci)(?:\(([^)]*)\))?!?:\s*(.+)$/i.exec(
      clean
    )
    if (!match) {
      continue
    }
    const [, kind, scope, message] = match
    if (
      /^(ci|build)$/i.test(kind) &&
      !/install|updater|packag(?:ing|er)|publish|download|distribut|安装|更新|下载|发布/i.test(
        [scope, message].join(' ')
      )
    ) {
      continue
    }
    const change = message.replace(/^[\s:：-]+/, '').trim()
    if (!hasChanges(change) || privateData(change)) {
      continue
    }
    const key = /^feat$/i.test(kind) ? '✨ 新增' : /^fix$/i.test(kind) ? '🐛 修复' : '⚡ 优化'
    groups[key].push(change)
  }
  const sections = Object.entries(groups).filter(([, entries]) => entries.length)
  const summary = sections
    .slice(0, 2)
    .map(([title, entries]) => `${title.split(' ')[1]}：${entries[0].replace(/[.。]$/, '')}。`)
  return [
    summary.join(''),
    ...sections.map(([title, entries]) => `### ${title}\n- ${entries.join('\n- ')}`)
  ].join('\n\n')
}

const windowsAssets = [
  'orca-windows-setup.exe',
  'orca-windows-setup.exe.blockmap',
  'latest.yml',
  'stable.yml'
]

export const macManifestAsset = 'nipcat-mac-update-manifest.json'

function macAssets(tag, { requireManifest = false } = {}) {
  if (!/^v\d+\.\d+\.\d+-nipcat\.\d+$/.test(tag)) {
    throw new Error('Expected a versioned Nipcat release tag.')
  }
  const zip = `Orca-${tag.slice(1)}-arm64-mac.zip`
  const assets = [
    'orca-macos-arm64.dmg',
    'orca-macos-arm64.dmg.blockmap',
    'latest-mac.yml',
    zip,
    `${zip}.blockmap`
  ]
  if (requireManifest) {
    assets.push(macManifestAsset)
  }
  return assets
}

export function macReady(files, tag, options = {}) {
  return macAssets(tag, options).every((name) => files.includes(name))
}

export function validateUpload(files, tag, platform, options = {}) {
  const expected =
    platform === 'macos' ? macAssets(tag, options) : platform === 'windows' ? windowsAssets : []
  if (platform === 'macos' && !options.requireManifest && files.includes(macManifestAsset)) {
    expected.push(macManifestAsset)
  }
  if (
    !expected.length ||
    files.length !== expected.length ||
    !expected.every((name) => files.includes(name))
  ) {
    throw new Error(`Invalid ${platform} asset set for ${tag}.`)
  }
}

function downloadBlock(files, tag, options = {}) {
  const windows = windowsAssets.every((file) => files.includes(file))
  const mac = macReady(files, tag, options)
  return [
    start,
    `- **Windows x64**：${
      windows ? '下载 `orca-windows-setup.exe`，安装后支持自动静默更新。' : '待补跑'
    }`,
    `- **macOS (Apple Silicon)**：${
      mac ? '下载 `orca-macos-arm64.dmg`，首次运行请右键点击 Orca，选择“打开”。' : '构建补齐中'
    }`,
    end
  ].join('\n')
}

export function buildNotes({
  existing = '',
  input = '',
  files = [],
  tag,
  repo = 'NipcatStudio/orca',
  previous,
  subjects,
  requireManifest = false
}) {
  const block = downloadBlock(files, tag, { requireManifest })
  let body = input.trim() || (hasChanges(existing) ? existing : '')
  if (body.includes(start) || body.includes(end)) {
    const rest = body.replace(downloads, '')
    if (rest.includes(start) || rest.includes(end)) {
      throw new Error('Invalid download markers.')
    }
    body = body.replace(downloads, body.includes('\r\n') ? block.replaceAll('\n', '\r\n') : block)
  } else {
    const prev = previous()
    const baseline = tag.split('-')[0]
    const content = body
      ? body
          .split(/\r?\n/)
          .filter((line) => !boilerplate.test(line.trim()))
          .join('\n')
          .trim()
      : fromCommits(subjects(prev)) ||
        `同步 stablyai/orca ${baseline} 稳定版，保留 Nipcat 的频道连接和自动更新功能。`
    const compare = `https://github.com/${repo}/compare/${prev.tag}...${tag}`
    body = [
      content,
      `### 下载与安装\n${block}`,
      `上游基线：\`stablyai/orca ${baseline}\` · [Full Changelog](${compare})\n`
    ].join('\n\n')
  }
  validate(body)
  return body
}

export function previousRelease(refs, tag) {
  const versions = new Map()
  for (const line of refs.split('\n')) {
    const match = /^([a-f0-9]+)\s+refs\/tags\/(v\d+\.\d+\.\d+-nipcat\.\d+)(?:\^\{\})?$/.exec(line)
    if (match) {
      versions.set(match[2], match[1])
    }
  }
  const compare = new Intl.Collator('en', { numeric: true }).compare
  const prev = [...versions.keys()]
    .filter((name) => compare(name, tag) < 0)
    .sort(compare)
    .at(-1)
  if (!prev) {
    return { tag: tag.split('-')[0] }
  }
  return { tag: prev, sha: versions.get(prev) }
}

export function history(prev, tag, commit = 'HEAD') {
  const base =
    prev.tag.split('-')[0] === tag.split('-')[0] && prev.sha
      ? prev.sha
      : upstreamBaseline(commit).sha
  return customCommits(base, commit)
    .map(({ subject }) => subject)
    .toReversed()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, file, ...names] = process.argv.slice(2)
  const requireManifest =
    Boolean(process.env.NIPCAT_UPDATE_SIGNING_PRIVATE_KEY) ||
    process.env.NIPCAT_MAC_REQUIRE_MANIFEST === 'true'
  if (mode === '--validate') {
    if (!file) {
      throw new Error('Expected --validate <notes-file>.')
    }
    validate(readFileSync(file, 'utf8'))
  } else if (mode === '--validate-assets') {
    validateUpload(names, process.env.TAG, file, { requireManifest })
    process.stdout.write(`${names.join('\n')}\n`)
  } else if (mode === '--mac-ready') {
    process.stdout.write(
      String(
        macReady(readFileSync(file, 'utf8').split(/\r?\n/), process.env.TAG, { requireManifest })
      )
    )
  } else {
    const {
      TAG: tag,
      RELEASE_NOTES: input,
      GH_REPO: repo,
      COMMIT_SHA: commit = 'HEAD'
    } = process.env
    const body = buildNotes({
      tag,
      repo,
      input: mode === '--refresh' ? '' : input,
      existing: readFileSync(0, 'utf8'),
      files: file ? readFileSync(file, 'utf8').trim().split(/\r?\n/) : [],
      previous: () => previousRelease(git('show-ref', '--tags', '--dereference'), tag),
      subjects: (prev) => history(prev, tag, commit),
      requireManifest
    })
    process.stdout.write(body)
  }
}
