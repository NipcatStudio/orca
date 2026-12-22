import { rmSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import { isPluginRepositoryPath } from '../../../../shared/plugins/installation/plugin-path-safety'
import { withoutByteOrderMark } from '../../../../shared/text/byte-order-mark'
import {
  PLUGIN_MANIFEST_FILENAME,
  parseHostPluginManifest
} from '../../../../shared/plugins/manifest/plugin-manifest'
import {
  devPluginConsentIdentity,
  fingerprintPluginConsent
} from '../../../../shared/plugins/approval/plugin-consent-fingerprint'
import { buildPluginWorkerEnv } from '../parent-process/plugin-worker-env'
import { hashPluginTree } from '../../artifacts/plugin-content-hash'
import { resolveContainedPluginArtifact } from '../../artifacts/plugin-contained-artifact'
import { assertCurrentMcpRoot } from '../../contributions/plugin-mcp-root'

const hostFile = lazyZodSchema(() => z.object({ servers: z.array(z.unknown()) }))
const launch = lazyZodSchema(() =>
  z.object({
    plugin: z.object({ key: z.string(), server: z.string(), bundled: z.literal('approved') }),
    args: z.array(z.string()),
    command: z.string()
  })
)

async function assertListed(
  file: string,
  key: string,
  name: string,
  args: string[]
): Promise<void> {
  const list = hostFile.parse(JSON.parse(await readFile(file, 'utf8')))
  const current = list.servers.some((value) => {
    const row = launch.safeParse(value).data
    return (
      row &&
      row.plugin.key === key &&
      row.plugin.server === name &&
      row.command === process.execPath &&
      JSON.stringify(row.args.slice(-args.length)) === JSON.stringify(args)
    )
  })
  if (!current) {
    throw new Error('Bundled MCP launch is no longer approved')
  }
}

// An agent may reuse an old command long after sync. Only execute the bytes we actually hashed.
export async function runBundledMcp(args: string[]): Promise<void> {
  const [, file, key, name, root, hash, mode, entry, fingerprint] = args
  if (
    args.length !== 9 ||
    !file ||
    !key ||
    !name ||
    !root ||
    !hash ||
    !mode ||
    !entry ||
    !fingerprint
  ) {
    throw new Error('Invalid or pending bundled MCP launch')
  }
  await assertListed(file, key, name, args)
  await assertCurrentMcpRoot(root, key, hash, mode)
  const snapshot = new Map<string, Buffer>()
  const tree = await hashPluginTree(root, { snapshot })
  if (!tree.ok || tree.hash !== hash || !snapshot.has(entry)) {
    throw new Error('Bundled MCP package changed after approval')
  }
  const raw = snapshot.get(PLUGIN_MANIFEST_FILENAME)
  if (!raw) {
    throw new Error('Missing bundled MCP manifest')
  }
  const parsed = parseHostPluginManifest(JSON.parse(withoutByteOrderMark(raw.toString('utf8'))))
  const identity = mode === 'dev' ? devPluginConsentIdentity(root, hash) : hash
  if (!parsed.ok || fingerprintPluginConsent(parsed.manifest, identity) !== fingerprint) {
    throw new Error('Bundled MCP approval changed')
  }
  const server = parsed.manifest.contributes.mcpServers.find(
    (item) => item.name === name && item.entry === entry
  )
  if (!server) {
    throw new Error('Missing reviewed MCP server')
  }
  await resolveContainedPluginArtifact(root, entry)
  const directory = await mkdtemp(join(tmpdir(), 'orca-mcp-'))
  process.once('exit', () => rmSync(directory, { recursive: true, force: true }))
  for (const [path, bytes] of snapshot) {
    if (!isPluginRepositoryPath(path)) {
      throw new Error('Invalid bundled file path')
    }
    const dest = join(directory, path)
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, bytes, { flag: 'wx' })
  }
  snapshot.clear()
  const script = await resolveContainedPluginArtifact(directory, entry)
  await assertCurrentMcpRoot(root, key, hash, mode)
  await assertListed(file, key, name, args)
  process.chdir(dirname(process.execPath))
  process.argv = [process.execPath, script, ...(server.args ?? [])]
  const allowed = buildPluginWorkerEnv()
  for (const key of Object.keys(process.env)) {
    delete process.env[key]
  }
  Object.assign(process.env, allowed, server.env)
  await import(pathToFileURL(script).href)
}
