import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { ORCA_CLOUD_TEAM_POLICY_FLAGS as flags } from '../../../shared/orca-profiles/orca-cloud-team-policy'
import { COMMUNITY_MARKETPLACE_GIT_SOURCE as community } from '../../../shared/plugins/catalog/plugin-install-link'
import { PluginMarketplaceService } from './plugin-marketplace-service'
import { PluginMarketplaceStore } from './plugin-marketplace-store'

const nipcat = {
  kind: 'git' as const,
  url: 'https://github.com/NipcatStudio/orca-plugins.git',
  ref: 'main'
}
let pluginsDataDir: string
let store: PluginMarketplaceStore

beforeEach(async () => {
  pluginsDataDir = await mkdtemp(join(tmpdir(), 'plugin-defaults-'))
  store = new PluginMarketplaceStore(pluginsDataDir)
})
afterEach(async () => {
  await rm(pluginsDataDir, { recursive: true, force: true })
})

function service(options: Partial<ConstructorParameters<typeof PluginMarketplaceService>[0]> = {}) {
  return new PluginMarketplaceService({
    pluginsDataDir,
    hostVersion: '1.4.309-nipcat.8',
    fetcher: async () => ({
      marketplaceCommit: 'a'.repeat(40),
      marketplace: { name: 'Catalog', owner: 'sample', plugins: [] }
    }),
    ...options
  })
}

it('waits for both third-party defaults and respects removal across restarts', async () => {
  const first = service({ hostVersion: '1.4.310', appVersion: '1.4.309-nipcat.8' })
  const pending = first.seedCommunitySource()
  const sources = await first.listSources()
  await pending
  expect(sources.map((s) => s.source)).toEqual(expect.arrayContaining([community, nipcat]))
  expect(sources).toHaveLength(2)
  for (const source of sources) {
    expect(source.official).toBe(false)
    await first.removeSource(source.id)
  }
  const restarted = service()
  await restarted.seedCommunitySource()
  expect(await restarted.listSources()).toEqual([])
})

it('preserves both markers across concurrent read-modify-writes', async () => {
  await Promise.all([store.markDefaultSeeded('community'), store.markDefaultSeeded('nipcat')])
  await service().seedCommunitySource()
  expect(await store.listSources()).toEqual([])
})

it('adds the new default independently on an old profile', async () => {
  await store.markDefaultSeeded('community')
  await service().seedCommunitySource()
  expect((await store.listSources()).map((s) => s.source)).toEqual([nipcat])
})

it('respects a custom ref for the same repository and its subsequent removal', async () => {
  const source = { ...nipcat, url: 'https://github.com/nipcatstudio/orca-plugins', ref: 'custom' }
  const { id } = await store.addSource(source)
  const first = service()
  await first.seedCommunitySource()
  expect((await first.listSources()).map((s) => s.source)).toEqual([source, community])
  await first.removeSource(id)
  const next = service()
  await next.seedCommunitySource()
  expect((await next.listSources()).map((s) => s.source)).toEqual([community])
})

it('retries only the failed default after its cooldown', async () => {
  let offline = true
  const current = service({
    fetcher: async ({ source }) => {
      if (offline && source.url === community.url) {
        throw new Error('offline')
      }
      return {
        marketplaceCommit: 'b'.repeat(40),
        marketplace: { name: 'Catalog', owner: 'sample', plugins: [] }
      }
    }
  })
  await expect(current.seedCommunitySource(0)).rejects.toThrow('offline')
  offline = false
  await current.seedCommunitySource(1)
  expect((await current.listSources()).map((s) => s.source)).toEqual([nipcat])
  await current.seedCommunitySource(600000)
  expect(await current.listSources()).toHaveLength(2)
})

it.each([
  [flags.allowMemberSources, community],
  [flags.communityPlugins, nipcat]
] as const)('honors %s independently', async (flag, allowed) => {
  await service({
    getTeamCapabilities: () => ({ refreshedAt: 0, flags: { [flag]: false } })
  }).seedCommunitySource()
  expect((await store.listSources()).map((s) => s.source)).toEqual([allowed])
})

it('does not restore defaults on corrupt markers', async () => {
  await mkdir(join(pluginsDataDir, 'marketplaces'))
  await writeFile(join(pluginsDataDir, 'marketplaces', 'seeded-defaults.json'), '{')
  await service().seedCommunitySource()
  expect(await store.listSources()).toEqual([])
})

it.each(['1.4.309', '1.4.309-nipcat.dev', undefined])(
  'leaves other builds unchanged (%s)',
  async (hostVersion) => {
    await service({ hostVersion }).seedCommunitySource()
    expect((await store.listSources()).map((s) => s.source)).toEqual([community])
  }
)
