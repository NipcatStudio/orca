import { expect, it } from 'vitest'
import {
  buildNotes,
  macReady,
  previousRelease,
  validate,
  validateUpload
} from './nipcat-release-notes.mjs'

const release = {
  tag: 'v1.2.3-nipcat.11',
  previous: () => ({ tag: 'v1.2.3-nipcat.10' })
}
const ticket = ['Item', '#123'].join(' ')
const macFiles = [
  'orca-macos-arm64.dmg',
  'orca-macos-arm64.dmg.blockmap',
  'latest-mac.yml',
  'Orca-1.2.3-nipcat.11-arm64-mac.zip',
  'Orca-1.2.3-nipcat.11-arm64-mac.zip.blockmap'
]
const windowsFiles = [
  'orca-windows-setup.exe',
  'orca-windows-setup.exe.blockmap',
  'latest.yml',
  'stable.yml'
]

it('accepts exactly the assets for the requested platform and release before upload', () => {
  expect(() => validateUpload(macFiles, release.tag, 'macos')).not.toThrow()
  expect(() => validateUpload(windowsFiles, release.tag, 'windows')).not.toThrow()
  expect(macReady([...windowsFiles, ...macFiles], release.tag)).toBe(true)
  expect(macReady(macFiles, 'v1.2.3-nipcat.12')).toBe(false)
  for (const other of [
    ...windowsFiles,
    'extra',
    'orca-1.2.3-nipcat.11-arm64-mac.zip',
    'Orca-1.2.3-nipcat.10-arm64-mac.zip',
    '--help',
    'latest-mac.yml'
  ]) {
    expect(() => validateUpload(macFiles.with(3, other), release.tag, 'macos')).toThrow(/Invalid/)
  }
  expect(() => validateUpload([...macFiles, 'latest.yml'], release.tag, 'macos')).toThrow(/Invalid/)
  expect(() =>
    validateUpload(windowsFiles.with(0, 'latest-mac.yml'), release.tag, 'windows')
  ).toThrow(/Invalid/)
})
const shell = [
  '## Orca 1.2.3 更新说明',
  '由 NipcatStudio/orca 构建发布（Tag：v1.2.3）。',
  '### 下载与更新',
  '- **Windows (x64 NSIS)**：已就绪',
  '- **macOS (Apple Silicon arm64)**：待补跑'
].join('\n')

it('uses the preceding numeric version and the commit behind its annotated tag on a retry', () => {
  const refs = [
    'a refs/tags/v1.2.3-nipcat.9',
    'b refs/tags/v1.2.3-nipcat.10',
    'c refs/tags/v1.2.3-nipcat.10^{}',
    'd refs/tags/v1.2.3-nipcat.11',
    'e refs/tags/v1.2.4-nipcat.1'
  ]
  expect(previousRelease(refs.join('\n'), release.tag)).toEqual({
    tag: 'v1.2.3-nipcat.10',
    sha: 'c'
  })
})

it('replaces existing copy only on explicit input and appends the baseline and comparison', () => {
  const input = '离线也能搜索历史记录。\n\n### ✨ 新增\n- 支持离线搜索。'
  const notes = buildNotes({ ...release, input, existing: '保留旧版快捷键。' })
  expect(notes.startsWith(input)).toBe(true)
  expect(notes).not.toContain('旧版')
  expect(notes).toContain('stablyai/orca v1.2.3')
  expect(notes).toContain(
    'https://github.com/NipcatStudio/orca/compare/v1.2.3-nipcat.10...v1.2.3-nipcat.11'
  )
})

it('rebuilds a legacy shell from relevant commits, omitting empty groups and ticket IDs', () => {
  const notes = buildNotes({
    ...release,
    existing: shell,
    subjects: () => [
      'Merge pull request',
      'chore(release): bump',
      'ci: lint scripts',
      'build: bump tooling',
      'fix: 恢复滚动位置',
      `feat(search): 搜索文件 (${ticket})`
    ]
  })
  expect(notes.split('### 下载')[0].trim()).toBe(
    '新增：搜索文件。修复：恢复滚动位置。\n\n### ✨ 新增\n- 搜索文件\n\n### 🐛 修复\n- 恢复滚动位置'
  )
  expect(buildNotes({ ...release, subjects: () => ['ci: publish macOS installer'] })).toContain(
    '### ⚡ 优化\n- publish macOS installer'
  )
})

it('refreshes only the marked block and preserves custom copy and line endings byte for byte', () => {
  const before = '搜索更快了。\r\n\r\n<!-- nipcat-downloads:start -->\r\n'
  const after = '\r\n<!-- nipcat-downloads:end -->\r\n\r\n[使用指南](guide)\r\n'
  const existing = `${before}旧状态${after}`
  const notes = buildNotes({ ...release, existing, files: macFiles })
  expect(notes).toBe(
    [
      before.trimEnd(),
      '- **Windows x64**：待补跑',
      '- **macOS (Apple Silicon)**：下载 `orca-macos-arm64.dmg`，首次运行请右键点击 Orca，选择“打开”。',
      after.slice(2)
    ].join('\r\n')
  )
  expect(buildNotes({ ...release, existing: notes, files: macFiles })).toBe(notes)
})

it('migrates unmarked custom highlights without keeping stale platform status', () => {
  const notes = buildNotes({ ...release, existing: ['启动速度更快。', shell].join('\n') })
  expect(notes.startsWith('启动速度更快。\n\n### 下载与安装')).toBe(true)
  expect(notes).not.toContain('已就绪')
})

it('blocks status-only notes with or without a marked download block', () => {
  expect(() => validate(shell)).toThrow(/Missing/)
  const generated = buildNotes({ ...release, subjects: () => ['chore(release): stamp version'] })
  expect(generated).toContain('同步 stablyai/orca v1.2.3')
  expect(buildNotes({ ...release, subjects: () => [] })).toBe(generated)
  expect(() => buildNotes({ ...release, input: shell, existing: '启动速度更快。' })).toThrow(
    /Missing/
  )
})

it('rejects internal tickets and private data anywhere in the final body', () => {
  for (const value of [
    ticket,
    ['', 'Users', 'example'].join('/'),
    ['D:', 'Users', 'example'].join('\\'),
    ['office', 'pc'].join('-'),
    [192, 168, 1, 2].join('.'),
    [100, 127, 1, 2].join('.'),
    ['demo', 'example.invalid'].join('@')
  ]) {
    expect(() => validate(['- 文件预览更快了。', value].join('\n'))).toThrow(/private data/)
  }
})
it('keeps a partial macOS upload pending until the matching ZIP blockmap arrives', () => {
  const files = macFiles.with(4, 'Orca-1.2.3-nipcat.10-arm64-mac.zip.blockmap')
  const pending = buildNotes({ ...release, files, input: '搜索更快了。' })
  expect(pending).toContain('构建补齐中')
  const complete = buildNotes({ ...release, existing: pending, files: macFiles })
  expect(complete).not.toContain('构建补齐中')
  expect(complete.startsWith('搜索更快了。')).toBe(true)
})

it('enforces the 6th macOS update manifest asset when signing is enabled while keeping 5-asset mode optional', () => {
  const manifest = 'nipcat-mac-update-manifest.json'
  const sixMacFiles = [...macFiles, manifest]
  // Without requireManifest: both 5-asset and 6-asset sets are accepted.
  expect(macReady(macFiles, release.tag)).toBe(true)
  expect(macReady(sixMacFiles, release.tag)).toBe(true)
  expect(() => validateUpload(macFiles, release.tag, 'macos')).not.toThrow()
  expect(() => validateUpload(sixMacFiles, release.tag, 'macos')).not.toThrow()

  // With requireManifest: 5-asset set is incomplete and rejected; 6-asset set passes.
  expect(macReady(macFiles, release.tag, { requireManifest: true })).toBe(false)
  expect(macReady(sixMacFiles, release.tag, { requireManifest: true })).toBe(true)
  expect(() => validateUpload(macFiles, release.tag, 'macos', { requireManifest: true })).toThrow(
    /Invalid/
  )
  expect(() =>
    validateUpload(sixMacFiles, release.tag, 'macos', { requireManifest: true })
  ).not.toThrow()
})
