const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const request = JSON.parse(fs.readFileSync(process.env.ORCA_WORKTREE_CREATOR_REQUEST_FILE, 'utf8'))
const behavior = process.env.CREATOR_TEST_BEHAVIOR || 'normal'
const git = (cwd, args) =>
  execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  }).trimEnd()
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`)
if (behavior === 'hang') {
  emit({ type: 'progress', stage: 'started' })
  setInterval(() => {}, 1000)
} else if (behavior === 'progress-forever') {
  setInterval(() => emit({ type: 'progress', stage: 'busy' }), 10)
} else if (behavior === 'large-output') {
  process.stdout.write('x'.repeat(1024 * 1024 + 1))
} else if (behavior === 'no-result') {
  process.exit(0)
} else if (behavior === 'garbage') {
  process.stdout.write('not json\n')
} else if (behavior === 'wrong-version') {
  emit({ type: 'result', protocolVersion: 99, repositories: [] })
} else {
  const repos = []
  const visit = (source, relativePath) => {
    const target = path.join(request.targetPath, relativePath)
    const commonDir = path.resolve(source, git(source, ['rev-parse', '--git-common-dir']))
    const base = relativePath ? 'HEAD' : request.baseOid
    const headOid = git(source, ['rev-parse', '--verify', base])
    const row = {
      relativePath,
      sourcePath: source,
      targetPath: target,
      branch: request.branch,
      branchCreated: true,
      gitDir: '',
      commonDir,
      headOid
    }
    repos.push(row)
    if (!request.dryRun) {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      if (behavior === 'fake') {
        fs.mkdirSync(target, { recursive: true })
      } else {
        git(source, ['worktree', 'add', '--no-track', '-b', request.branch, target, base])
        row.gitDir = git(target, ['rev-parse', '--absolute-git-dir'])
      }
    }
    const entries = git(source, ['ls-files', '--stage', '-z']).split('\0')
    for (const entry of entries) {
      if (entry.startsWith('160000 ')) {
        const name = entry.slice(entry.indexOf('\t') + 1)
        visit(path.join(source, name), path.join(relativePath, name))
      }
    }
  }
  emit({ type: 'progress', stage: 'registering', files: 0 })
  visit(request.sourcePath, '')
  if (behavior === 'change-index') {
    fs.appendFileSync(
      path.resolve(
        request.sourcePath,
        git(request.sourcePath, ['rev-parse', '--git-path', 'index'])
      ),
      'bad'
    )
  }
  if (behavior === 'change-head') {
    git(request.sourcePath, [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '--allow-empty',
      '-m',
      'changed'
    ])
  }
  if (behavior === 'shared-index') {
    const src = path.resolve(
      request.sourcePath,
      git(request.sourcePath, ['rev-parse', '--git-path', 'index'])
    )
    const dst = path.join(repos[0].gitDir, 'index')
    fs.unlinkSync(dst)
    fs.linkSync(src, dst)
  }
  if (behavior === 'escape') {
    repos[0].targetPath = request.sourcePath
  }
  if (behavior === 'dry-branch') {
    git(request.sourcePath, ['branch', 'unexpected'])
  }
  if (behavior === 'dry-write') {
    fs.mkdirSync(request.targetPath, { recursive: true })
  }
  emit({ type: 'result', protocolVersion: 1, repositories: repos })
}
