import { build } from 'esbuild'
import { isBuiltin } from 'node:module'
import { mkdir, readFile, writeFile, copyFile, readdir, lstat, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
const root = fileURLToPath(new URL('..', import.meta.url))
const local = process.argv.includes('--local')
const output = resolve(root, local ? 'dist' : '../../resources/connectors/orca-discord-connector')
const manifest = JSON.parse(await readFile(join(root, 'orca-plugin.json'), 'utf8'))
assert.equal(manifest.main, 'worker.mjs')
const optional = {
  name: 'skip-native-accelerators',
  setup(plugin) {
    plugin.onResolve({ filter: /^(zlib-sync|bufferutil|utf-8-validate)$/ }, (args) => ({
      path: args.path,
      namespace: 'disabled'
    }))
    plugin.onLoad({ filter: /.*/, namespace: 'disabled' }, () => ({
      contents: `throw Error('Use JS fallback')`,
      loader: 'js'
    }))
    plugin.onResolve({ filter: /^[\w/]+$/ }, ({ path }) =>
      isBuiltin(path) ? { path: `node:${path}`, external: true } : undefined
    )
  }
}
const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/main.ts'],
  platform: 'node',
  target: 'node24',
  format: 'esm',
  bundle: true,
  write: false,
  metafile: true,
  minify: true,
  keepNames: true,
  legalComments: 'eof',
  plugins: [optional],
  banner: {
    js: `import {createRequire} from 'node:module';const require=createRequire(import.meta.url);`
  }
})
const imports = new Set(
  Object.values(result.metafile.outputs).flatMap((o) => o.imports.map((i) => i.path))
)
for (const spec of imports) {
  assert(spec.startsWith('node:') && isBuiltin(spec), `Unexpected external: ${spec}`)
}
async function check(dir) {
  for (const entry of await readdir(dir)) {
    const path = join(dir, entry),
      stat = await lstat(path)
    assert(!stat.isSymbolicLink(), 'Symlink in staged plugin')
    if (stat.isDirectory()) {
      await check(path)
    }
  }
}
await mkdir(output, { recursive: true })
assert.equal(
  await realpath(output),
  local
    ? join(await realpath(root), 'dist')
    : join(await realpath(`${root}/../..`), 'resources', 'connectors', 'orca-discord-connector')
)
await check(output)
const allowed = new Set(['worker.mjs', 'orca-plugin.json', 'panel'])
for (const f of await readdir(output)) {
  assert(allowed.has(f), 'Unexpected file in staged plugin')
}
await mkdir(join(output, 'panel'), { recursive: true })
for (const f of await readdir(join(output, 'panel'))) {
  assert(f === 'settings.html', 'Unexpected file in staged panel')
}
await writeFile(join(output, manifest.main), result.outputFiles[0].contents)
for (const path of ['panel/settings.html', 'orca-plugin.json']) {
  await copyFile(join(root, path), join(output, path))
}
await check(output)
const worker = await import(pathToFileURL(join(output, manifest.main)).href)
const calls = [],
  handlers = new Map()
const noop = { dispose() {} }
const api = {
  host: {
    async call(name, params) {
      calls.push(name)
      assert.equal(params.source, 'discord-bot')
      if (name === 'channel.bots.list') {
        return { bots: [] }
      }
      return { ok: true }
    }
  },
  panels: {
    handle() {
      return noop
    }
  },
  channels: {
    handle(name, fn) {
      handlers.set(name, fn)
      return noop
    }
  },
  log() {
    throw new Error('Unexpected activation warning')
  }
}
await worker.default(api)
assert.deepEqual(
  [...handlers.keys()].sort(),
  [
    'status',
    'statusSummary',
    'sendReply',
    'act',
    'react',
    'downloadAskerImage',
    'threadKeyOfRef',
    'wakingMessageRef',
    'canLeaveThread',
    'threadMuteChanged',
    'settingsInvoke',
    'botsChanged',
    'itemsChanged',
    'drainReplies',
    'seamEvent',
    'outboxSettled',
    'stop'
  ].sort()
)
const summary = await handlers.get('statusSummary')(
  { botId: 'not-configured' },
  { source: 'discord-bot', signal: new AbortController().signal }
)
assert.equal(summary.connected, false)
await worker.deactivate()
assert.deepEqual(calls, [
  'channel.bots.list',
  'channel.register',
  'channel.seam.watch',
  'channel.seam.unwatch'
])
console.log(
  `${output}: ${result.outputFiles[0].contents.length} bytes, 0 symlinks, ${imports.size} Node builtins, 17 handlers, activate/deactivate passed`
)
