import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const start = '<!-- nipcat-downloads:start -->'
const end = '<!-- nipcat-downloads:end -->'
const downloads = /<!-- nipcat-downloads:start -->[\s\S]*?<!-- nipcat-downloads:end -->/
const item = /item\s*#\s*\d+/i
// Match prepare's privacy gate, including both literal and escaped Windows paths.
const privateData =
  /\/(?:users|home|tmp|volumes)\/[\w.-]+|[a-z]:\\|\b[a-z]:\/(?!\/)|\b(?:home|work|office)-(?:pc|mac)\b|\bmac-(?:air|mini|pro|studio)\b|\b(?:192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b|[\w.+-]+@[\w.-]+\.[a-z]{2,}/i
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
  if (item.test(notes) || privateData.test(notes)) {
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
    if (!hasChanges(change)) {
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

function downloadBlock(files) {
  const windows = [
    'orca-windows-setup.exe',
    'orca-windows-setup.exe.blockmap',
    'latest.yml',
    'stable.yml'
  ].every((file) => files.includes(file))
  const mac =
    files.includes('orca-macos-arm64.dmg') &&
    files.includes('latest-mac.yml') &&
    files.some((file) => /mac.*\.zip$/.test(file))
  return [
    start,
    `- **Windows x64**：${
      windows ? '下载 `orca-windows-setup.exe`，安装后支持自动静默更新。' : '待补跑'
    }`,
    `- **macOS (Apple Silicon)**：${
      mac ? '下载 `orca-macos-arm64.dmg`，首次运行请右键点击 Orca，选择“打开”。' : '待补跑'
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
  subjects
}) {
  const block = downloadBlock(files)
  let body = input.trim() || (hasChanges(existing) ? existing : '')
  if (body.includes(start) || body.includes(end)) {
    const rest = body.replace(downloads, '')
    if (rest.includes(start) || rest.includes(end)) {
      throw new Error('Invalid download markers.')
    }
    body = body.replace(downloads, body.includes('\r\n') ? block.replaceAll('\n', '\r\n') : block)
  } else {
    const prev = previous()
    const content = body
      ? body
          .split(/\r?\n/)
          .filter((line) => !boilerplate.test(line.trim()))
          .join('\n')
          .trim()
      : fromCommits(subjects(prev))
    const baseline = tag.split('-')[0]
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

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim()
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
    throw new Error('No previous Nipcat release tag found.')
  }
  return { tag: prev, sha: versions.get(prev) }
}

function history(remote, prev, commit) {
  if (git('rev-parse', '--is-shallow-repository') === 'true') {
    for (const depth of [128, 1024, 4096]) {
      git('fetch', '--no-tags', '--filter=tree:0', `--depth=${depth}`, remote, prev.sha, commit)
      if (git('rev-parse', '--is-shallow-repository') === 'false') {
        break
      }
      const shallow = readFileSync(git('rev-parse', '--git-path', 'shallow'), 'utf8')
        .trim()
        .split('\n')
      const range = git('rev-list', '--first-parent', `${prev.sha}..${commit}`).split('\n')
      if (!range.some((sha) => shallow.includes(sha))) {
        break
      }
      if (depth === 4096) {
        throw new Error('Incomplete history. Supply release_notes.')
      }
    }
  }
  return git('log', '--first-parent', '--no-merges', '--format=%s', `${prev.sha}..${commit}`).split(
    '\n'
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, file] = process.argv.slice(2)
  if (mode === '--validate') {
    validate(readFileSync(file, 'utf8'))
  } else {
    const {
      TAG: tag,
      RELEASE_NOTES: input,
      GH_REPO: repo,
      RELEASE_REMOTE: remote = 'origin',
      COMMIT_SHA: commit = 'HEAD'
    } = process.env
    const body = buildNotes({
      tag,
      repo,
      input: mode === '--refresh' ? '' : input,
      existing: readFileSync(0, 'utf8'),
      files: file ? readFileSync(file, 'utf8').trim().split(/\r?\n/) : [],
      previous: () => previousRelease(git('ls-remote', '--tags', remote, 'v*-nipcat.*'), tag),
      subjects: (prev) => history(remote, prev, commit)
    })
    process.stdout.write(body)
  }
}
