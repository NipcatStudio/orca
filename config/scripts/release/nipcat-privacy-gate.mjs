import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { git, upstreamBaseline } from './nipcat-sync-replay.mjs'

const targets = [
  '.github/actions/nipcat-build-macos/action.yml',
  '.github/workflows/nipcat-*.yml',
  '.github/workflows/sync-upstream.yml',
  'config/scripts/release/nipcat-*.mjs',
  'config/scripts/release/nipcat-*.sh',
  'config/scripts/release/nipcat-*.py',
  'config/scripts/release/workflow-contracts/nipcat-*.mjs',
  'config/scripts/release/private-mac-runner-workflow.example.yml',
  'config/scripts/desktop-distribution/nipcat-*.mjs',
  'src/main/gemini-web-connector',
  'src/main/local-bridge-connector',
  'src/shared/history-swipe',
  'src/shared/updater/release-channel.ts',
  'src/main/window/main-window/main-window-swipe-navigation.ts',
  'src/main/updater/mac-install/macos-squirrel-signature.ts',
  'src/main/updater/releases/updater-github-private-releases.ts',
  'src/main/updater/releases/updater-github-private-assets.ts',
  'src/main/updater/releases/updater-github-private-feed-server.ts'
]
const host = /\b(?:home|work|office)-(?:pc|mac)\b|\bmac-(?:air|mini|pro|studio)\b/i
const network =
  /\b(?:192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/
const local = /\/(?:users|home|tmp|volumes)\/[\p{L}\d_.-]+|\b[a-z]:\\|\b[a-z]:\/(?!\/)/iu
const email = /[\w.+-]+@([\w.-]+\.[a-z]{2,})/gi
const ticket = /item\s*#\s*\d+/i

export function privateData(text, path = '') {
  if (host.test(text) || network.test(text)) {
    return true
  }
  if (!path) {
    return (
      /[a-z]:\\/i.test(text) || local.test(text) || ticket.test(text) || text.search(email) !== -1
    )
  }
  const fixture = /(?:\btests?[-/]|\/fixtures\/|\.test\.|\.spec\.)/.test(path)
  for (const [, domain] of text.matchAll(email)) {
    if (/^users\.noreply\.github\.com$/i.test(domain)) {
      continue
    }
    if (fixture && /^(?:example\.(?:com|org|invalid)|(?:\d+\.)+\d+\.patch)$/i.test(domain)) {
      continue
    }
    if (
      /(^|\/)(vendor|third_party)\//.test(path) &&
      /^\s*(?:\/\/|\/\*|\*)\s*(?:copyright|author)\b/i.test(text)
    ) {
      continue
    }
    return true
  }
  if (ticket.test(text)) {
    return true
  }
  // Only exempt the synthetic paths used by existing fixtures and documentation.
  let line = text
  if (fixture) {
    line = line.replace(
      /\/tmp\/(?:agent-session-attachments|mock-home|project|(?:report|broken|demo|page)\.html|task\.md|scout|bot-home|out|report\.png|a\.png)\b|\/home\/dev\/\.claude|\/home\/dev\/\.codex|\/home\/me\/|[zqd]:[\\/]+(?:reports[\\/]+|demo[\\/]+|bots[\\/]+|summary\.html|中文 空格)|[c]:\/(?:a\.js|windows\/system32\/(?:calc|notepad)\.exe)|[c]:\\\\a_b\b/gi,
      ''
    )
  }
  if (path === 'docs/reference/custom-worktree-creators.md') {
    line = line.replace(/[C]:\/tools\/creator\.exe|[Z]:\\OrcaCowDemo/g, '')
  }
  if (path === 'examples/plugins/review-viewer/orca-plugin.json') {
    line = line.replace(/[D]:\/Builds/g, '')
  }
  if (path.endsWith('/local-bridge-protocol.ts')) {
    line = line.replace(/\/tmp\/orca-bridge\.sock/g, '')
  }
  return local.test(line.replace(/\bt:\\d\+|[D]:\/\.\.\.|\\[w]:\/\]/g, ''))
}

export function scan({ ref = 'HEAD', base, paths = [] } = {}) {
  const head = git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`)
  const requestedBase = base?.trim() || process.env.NIPCAT_UPSTREAM_BASE?.trim()
  const baseline = requestedBase
    ? git('rev-parse', '--verify', '--end-of-options', `${requestedBase}^{commit}`)
    : upstreamBaseline(head).sha
  if (requestedBase && git('merge-base', baseline, head) !== baseline) {
    throw new Error('The selected privacy baseline is not an ancestor of the target.')
  }
  const hits = new Set()
  function inspect(path, n, line) {
    if (privateData(line, path)) {
      hits.add(`${path}:${n}`)
    }
  }
  let path
  let n
  const diffOutput = execFileSync(
    'git',
    ['diff', '--no-ext-diff', '--no-color', '--no-renames', '-U0', `${baseline}..${head}`, '--'],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 }
  )
  for (const line of diffOutput.split('\n')) {
    if (line.startsWith('diff --git ')) {
      path = undefined
    } else if (!path && line.startsWith('+++ b/')) {
      path = line.slice(6)
    } else if (line.startsWith('@@ ')) {
      n = Number(/\+(\d+)/.exec(line)[1])
    } else if (line.startsWith('+')) {
      inspect(path ?? 'diff', n++, line.slice(1))
    }
  }
  const files = git('ls-tree', '-r', '--name-only', head).split('\n')
  for (const target of targets
    .filter((value) => value.startsWith('src/') || value.startsWith('connectors/'))
    .concat(paths)) {
    if (!files.some((file) => file === target || file.startsWith(`${target}/`))) {
      throw new Error(`Privacy gate path missing: ${target}`)
    }
  }
  const lines = git('grep', '-I', '-n', '-z', '-e', '.', head, '--', ...targets, ...paths)
  for (const record of lines.split('\n')) {
    const [file, number, line] = record.split('\0')
    inspect(file.slice(head.length + 1), number, line)
  }
  if (hits.size) {
    throw new Error(`Privacy gate blocked sensitive data at:\n${[...hits].join('\n')}`)
  }
  console.log(`Privacy gate passed with zero sensitive matches. Base ${baseline}, ref ${head}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      ref: { type: 'string' },
      base: { type: 'string' },
      paths: { type: 'string', multiple: true }
    }
  })
  scan({
    ...values,
    paths: [...(values.paths ?? []), ...positionals].flatMap((path) => path.split(','))
  })
}
