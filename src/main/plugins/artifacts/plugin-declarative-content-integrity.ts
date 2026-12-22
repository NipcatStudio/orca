import { hasDeclarativePluginContributions } from '../../../shared/plugins/approval/plugin-consent-fingerprint'
import {
  PLUGIN_MANIFEST_FILENAME,
  type PluginManifest
} from '../../../shared/plugins/manifest/plugin-manifest'
import { declaredPluginPaths } from './plugin-artifact-validation'
import { hashPluginTree, type PluginTreeHashResult } from './plugin-content-hash'
import { pluginTreeHashMatches } from './plugin-content-integrity'
import type { ValidDiscoveredPlugin } from '../discovery/plugin-discovery'

// Bundled servers import sibling code, so even dev approvals must bind the full tree.
export function hashDeclarativePluginContent(
  rootDir: string,
  manifest: PluginManifest,
  isDev: boolean
): Promise<PluginTreeHashResult> {
  if (!isDev || manifest.contributes.mcpServers.some((server) => server.entry)) {
    return hashPluginTree(rootDir)
  }
  const bound = [
    PLUGIN_MANIFEST_FILENAME,
    ...manifest.contributes.vmRecipes.map(({ path }) => path)
  ]
  return hashPluginTree(rootDir, {
    devFolder: true,
    manifestPaths: declaredPluginPaths(manifest),
    only: new Set(bound.map((path) => path.replaceAll('\\', '/').toLowerCase()))
  })
}

/** Declarative bytes execute later, so every read must still match the content identity the
 *  user reviewed rather than a cached discovery-time snapshot. */
export async function verifyDeclarativePluginContent(plugin: ValidDiscoveredPlugin): Promise<void> {
  if (!hasDeclarativePluginContributions(plugin.manifest)) {
    return
  }
  if (!plugin.consentContentHash) {
    throw new Error(`plugin ${plugin.pluginKey} has no declarative consent content identity`)
  }
  const actual = await hashDeclarativePluginContent(plugin.rootDir, plugin.manifest, plugin.isDev)
  if (!actual.ok) {
    throw new Error(`plugin ${plugin.pluginKey} declarative content is unreadable: ${actual.error}`)
  }
  if (!pluginTreeHashMatches(actual.hash, plugin.consentContentHash)) {
    throw new Error(`plugin ${plugin.pluginKey} declarative content changed since it was reviewed`)
  }
}
