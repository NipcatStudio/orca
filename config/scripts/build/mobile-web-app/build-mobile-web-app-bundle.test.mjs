// Content names and chunk anchors must not depend on metafile order, and route hooks must never restart esbuild inside a build.
import { realpathSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { mobileWebAppBuildOptions, renameOutputsByContent } from './build-mobile-web-app-bundle.mjs'
import {
  ROUTE_ENTRY_NAMESPACE,
  entryStaticClosure,
  lazyModulesToAnchor
} from './mobile-web-app-chunk-grouping.mjs'

const mobileDir = fileURLToPath(new URL('../../../../mobile', import.meta.url))
const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0)
const LAZY_ENTRY_NAMESPACE = 'orca-lazy-entry'

const LAZY_ENTRIES = [
  ['dist/app.js', 'app.json', ['z', 'a', 'm']],
  ['dist/package.js', 'package.json', ['b', 'aa']],
  ['dist/tsconfig.js', 'tsconfig.json', ['c']]
]

const SHUFFLED_LAZY_ENTRIES = [
  ['dist/tsconfig.js', 'tsconfig.json', ['c']],
  ['dist/package.js', 'package.json', ['aa', 'b']],
  ['dist/app.js', 'app.json', ['m', 'z', 'a']]
]

const ENTRY_IMPORTS = [
  { kind: 'import-statement', path: 'dist/boot.js' },
  { kind: 'import-statement', path: 'dist/assets.js' },
  { kind: 'dynamic-import', path: 'dist/route.js' }
]

function metafile(entryImports, lazyEntries) {
  const outputs = new Map([
    [
      'dist/entry.js',
      {
        entryPoint: 'web-entry/index.tsx',
        imports: entryImports,
        inputs: { 'web-entry/index.tsx': {} }
      }
    ],
    ['dist/boot.js', { imports: [], inputs: { 'src/boot.ts': {} } }],
    ['dist/assets.js', { imports: [], inputs: { 'src/assets.ts': {} } }],
    [
      'dist/route.js',
      {
        entryPoint: 'app.json',
        imports: [{ kind: 'import-statement', path: 'dist/boot.js' }],
        inputs: { 'src/route.ts': {} },
        exports: ['route']
      }
    ],
    ...lazyEntries.map(([output, entryPoint, exports]) => [
      output,
      {
        entryPoint,
        imports: [{ kind: 'import-statement', path: 'dist/boot.js' }],
        inputs: { [entryPoint]: {} },
        exports
      }
    ])
  ])
  return {
    inputs: Object.fromEntries(
      [...outputs.values()].flatMap((output) =>
        Object.keys(output.inputs).map((input) => [input, {}])
      )
    ),
    outputs: Object.fromEntries(outputs)
  }
}

describe('entryStaticClosure', () => {
  it('returns boot scripts in sorted order regardless of metafile import order', () => {
    const closure = entryStaticClosure(metafile(ENTRY_IMPORTS, LAZY_ENTRIES), 'dist/entry.js')
    const reversed = entryStaticClosure(
      metafile(ENTRY_IMPORTS.toReversed(), SHUFFLED_LAZY_ENTRIES),
      'dist/entry.js'
    )
    expect([...closure]).toEqual(['dist/assets.js', 'dist/boot.js', 'dist/entry.js'])
    expect([...reversed]).toEqual([...closure])
  })
})

describe('lazyModulesToAnchor', () => {
  it('anchors lazy modules and exports in sorted order regardless of metafile key order', () => {
    const forward = lazyModulesToAnchor(metafile(ENTRY_IMPORTS, LAZY_ENTRIES), 'dist/entry.js')
    const reversed = lazyModulesToAnchor(
      metafile(ENTRY_IMPORTS.toReversed(), SHUFFLED_LAZY_ENTRIES),
      'dist/entry.js'
    )
    expect([...reversed.entries()]).toEqual([...forward.entries()])
    expect([...forward.entries()].map(([path, exports]) => [basename(path), exports])).toEqual([
      ['app.json', ['a', 'm', 'z']],
      ['package.json', ['aa', 'b']],
      ['tsconfig.json', ['c']]
    ])
    expect([...forward.keys()]).toEqual(
      LAZY_ENTRIES.map(([, entryPoint]) => realpathSync(resolve(mobileDir, entryPoint))).sort(
        compare
      )
    )
  })
})

const OUTPUT_FILES = [
  { name: 'a.js', contents: 'export const value = "/assets/m.js+/assets/z.js"\n' },
  { name: 'm.js', contents: 'export const leaf = true\n' },
  { name: 'z.js', contents: 'export const leaf = false\n' }
]

function outputFiles() {
  return OUTPUT_FILES.map(({ name, contents }) => ({
    path: join('dist', name),
    contents: Buffer.from(contents, 'utf8')
  }))
}

describe('renameOutputsByContent', () => {
  it('names outputs identically when metafile outputs and imports arrive in another order', () => {
    const forward = renameOutputsByContent(
      {
        outputs: {
          'dist/a.js': {
            imports: [{ path: 'dist/m.js' }, { path: 'dist/z.js' }, { path: 'dist/m.js' }]
          },
          'dist/m.js': { imports: [] },
          'dist/z.js': { imports: [] }
        }
      },
      outputFiles()
    )
    const reversed = renameOutputsByContent(
      {
        outputs: {
          'dist/z.js': { imports: [] },
          'dist/m.js': { imports: [] },
          'dist/a.js': {
            imports: [{ path: 'dist/z.js' }, { path: 'dist/m.js' }, { path: 'dist/z.js' }]
          }
        }
      },
      outputFiles()
    )
    expect([...reversed.entries()]).toEqual([...forward.entries()])
    expect([...forward.keys()]).toEqual(['m.js', 'z.js', 'a.js'])
    expect(forward.get('a.js').bytes.toString('utf8')).toBe(
      `export const value = "/assets/${forward.get('m.js').name}+/assets/${forward.get('z.js').name}"\n`
    )
  })
})

const ROUTES = [{ key: './h/index.tsx', module: '/repo/mobile/app/h/index.tsx' }]
const SHARED_MODULES = ['/repo/mobile/src/shared-a.ts', '/repo/mobile/src/shared-b.ts']
const LAZY_PATH = '/repo/mobile/app/h/lazy.tsx'
const ANCHORS = 'import "/repo/mobile/web-entry/boot.ts"\n'
const EXPECTED_SHARED = SHARED_MODULES.map((module) => `import ${JSON.stringify(module)}\n`).join(
  ''
)

function routeManifestLoadHooks(options) {
  const plugin = options.plugins.find(({ name }) => name === 'orca-route-manifest')
  const loads = []
  plugin.setup({
    onLoad({ namespace }, callback) {
      loads.push({ namespace, callback })
    },
    onResolve() {}
  })
  const callbackFor = (namespace) => {
    const hook = loads.find((candidate) => candidate.namespace === namespace)
    expect(hook, namespace).toBeDefined()
    return hook.callback
  }
  return {
    route: callbackFor(ROUTE_ENTRY_NAMESPACE),
    lazy: callbackFor(LAZY_ENTRY_NAMESPACE)
  }
}

describe('routeManifestPlugin through mobileWebAppBuildOptions', () => {
  it('returns precomputed anchors synchronously from route and lazy onLoad hooks', () => {
    const lazyModules = new Map([[LAZY_PATH, ['alpha', 'omega']]])
    const options = mobileWebAppBuildOptions(ROUTES, SHARED_MODULES, lazyModules, null, ANCHORS)
    const { route, lazy } = routeManifestLoadHooks(options)
    const routeResult = route({ path: ROUTES[0].module })
    expect(routeResult).not.toBeInstanceOf(Promise)
    expect(routeResult.then).toBeUndefined()
    expect(routeResult.contents).toBe(
      `${ANCHORS}${EXPECTED_SHARED}export { default } from ${JSON.stringify(ROUTES[0].module)}\n`
    )
    const lazyResult = lazy({ path: LAZY_PATH })
    expect(lazyResult).not.toBeInstanceOf(Promise)
    expect(lazyResult.then).toBeUndefined()
    expect(lazyResult.contents).toBe(
      `${ANCHORS}${EXPECTED_SHARED}export { alpha, omega } from ${JSON.stringify(LAZY_PATH)}\n`
    )
  })

  it('fails closed when anchors are not passed', () => {
    const lazyModules = new Map([[LAZY_PATH, ['alpha', 'omega']]])
    const options = mobileWebAppBuildOptions(ROUTES, SHARED_MODULES, lazyModules, null)
    const { route, lazy } = routeManifestLoadHooks(options)
    expect(() => route({ path: ROUTES[0].module })).toThrow('requires precomputed anchors')
    expect(() => lazy({ path: LAZY_PATH })).toThrow('requires precomputed anchors')
  })
})
