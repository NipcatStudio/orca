import { localPostAllowed, localReplyAllowed } from './local-channel-act-dispatch'
import { configuredDmOwner } from './local-channel-dm-owner'
import { describe, expect, it, vi } from 'vitest'
import { writeChatLink } from './external-conversation-link-writes'
import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import {
  allLinks,
  readLinks,
  removeLink,
  reconcileDuplicateConversationLinks,
  writeLink,
  type ExternalConversationLinkStore
} from './external-conversation-links'

function createMemoryStore(
  initialFolders: Record<string, ExternalConversationLink[]>
): ExternalConversationLinkStore {
  const folders = new Map<
    string,
    { id: string; externalConversations: ExternalConversationLink[] }
  >(
    Object.entries(initialFolders).map(([id, links]) => [
      id,
      { id, externalConversations: [...links] }
    ])
  )
  return {
    getRepos: () => [],
    getWorktreeMeta: () => undefined,
    getAllWorktreeMeta: () => ({}),
    setWorktreeMeta: () => undefined,
    getFolderWorkspace: (id) => folders.get(id),
    getFolderWorkspaces: () => [...folders.values()],
    updateFolderWorkspace: (id, patch) => {
      const existing = folders.get(id)
      if (!existing) {
        return
      }
      folders.set(id, {
        ...existing,
        externalConversations: patch.externalConversations ?? existing.externalConversations
      })
    }
  }
}

function dmLink(sessionId: string, createdAt: number): ExternalConversationLink {
  return {
    source: 'testchan',
    externalId: 'opaque',
    sessionId,
    agent: 'claude',
    localDm: { ownerId: 'person', placeId: 'direct' },
    paneKey: `chat:${sessionId}`,
    bot: { kind: 'bot-lane', botId: 'bot-1', laneId: `lane-${sessionId}` },
    createdAt
  }
}

const router = {
  getBots: () => [
    {
      id: 'bot-1',
      chatSessionId: null,
      localChannels: { testchan: { defaultInboundLaneId: 'router' } }
    }
  ],
  getBotLanes: () => ({
    lanes: [{ id: 'router', botId: 'bot-1', state: 'active' as const, currentChatId: 'main' }]
  })
}

describe('External conversation links single-owner invariants', () => {
  it('writeLink removes duplicate conversation links from other workspaces so one externalId has a single global owner', () => {
    const store = createMemoryStore({
      'folder-a': [dmLink('sess-a', 100)],
      'folder-b': []
    })
    const wsA = { worktreeId: folderWorkspaceKey('folder-a'), sshHostId: null }
    const wsB = { worktreeId: folderWorkspaceKey('folder-b'), sshHostId: null }

    writeLink(store, wsB, dmLink('sess-b', 200))

    expect(readLinks(store, wsA)).toEqual([])
    const remaining = [...allLinks(store)]
    expect(remaining).toHaveLength(1)
    expect(remaining[0]?.link.sessionId).toBe('sess-b')
    expect(remaining[0]?.workspace.worktreeId).toBe(wsB.worktreeId)
  })

  it('reconciles once to the configured active owner, even across folders and within one folder', () => {
    const store = {
      ...createMemoryStore({
        a: [dmLink('side', 200)],
        b: [dmLink('old', 150), dmLink('main', 100)]
      }),
      ...router
    }
    const reconcile = () =>
      reconcileDuplicateConversationLinks(store, 'testchan', (link) =>
        configuredDmOwner(store, link)
      )
    expect(reconcile()).toBe(2)
    expect(reconcile()).toBe(0)
    expect([...allLinks(store)].map(({ link }) => link.sessionId)).toEqual(['main'])
  })

  it('removes all stale copies but not the same id from another source', () => {
    const other = { ...dmLink('other', 10), source: 'another' }
    const store = createMemoryStore({ a: [dmLink('main', 100)], b: [dmLink('side', 200), other] })
    removeLink(store, dmLink('main', 100))
    expect([...allLinks(store)].map(({ link }) => link.sessionId)).toEqual(['other'])
  })

  it('lets the DM owner report after mail, local input or a different thread without a DM delivery', async () => {
    const link = dmLink('side', 100)
    const store = { ...createMemoryStore({ a: [link] }), ...router }
    const provider = { source: link.source }
    const input = { botId: 'bot-1', sessionId: 'main', ref: 'direct' }
    const thread = {
      key: { source: link.source, externalId: 'group' },
      routeKind: 'thread' as const,
      turnId: 2,
      worktreeId: 'a',
      place: 'group',
      answerDeliveryId: 'other'
    }
    expect(await localPostAllowed(store, provider, { ...input, collaborationMail: true })).toBe(
      true
    )
    expect(await localPostAllowed(store, provider, input)).toBe(true)
    expect(await localPostAllowed(store, provider, { ...input, sessionId: 'side' })).toBe(false)
    expect(await localPostAllowed(store, provider, { ...input, target: thread })).toBe(true)
    expect(
      await localPostAllowed(store, provider, { ...input, ref: link.externalId, botId: 'another' })
    ).toBe(false)
  })

  it('honors legacy mode only for a live reply with its own delivery', () => {
    const link = dmLink('side', 100)
    const store = {
      ...createMemoryStore({ a: [link] }),
      ...router
    }
    const target = {
      key: link,
      turnId: 1,
      worktreeId: 'a',
      place: 'DM',
      bot: link.bot,
      answerDeliveryId: 'old'
    }
    try {
      vi.stubEnv('ORCA_DM_EGRESS_LEGACY_MODE', undefined)
      expect(localReplyAllowed(store, 'side', target)).toBe(true)
      expect(localReplyAllowed(store, 'side', { ...target, answerDeliveryId: undefined })).toBe(
        false
      )
      expect(localReplyAllowed(store, 'side', { ...target, routeKind: 'default_dm' })).toBe(false)
      vi.stubEnv('ORCA_DM_EGRESS_LEGACY_MODE', 'enforce')
      expect(localReplyAllowed(store, 'side', target)).toBe(false)
      expect(localReplyAllowed(store, 'side', { ...target, routeKind: 'explicit_target' })).toBe(
        true
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('blocks direct aliases without confusing other rooms of the same account', async () => {
    const link = {
      ...dmLink('main', 100),
      externalId: 'app:direct:home',
      opener: { role: 'owner' as const, name: 'Alice', dm: true as const }
    }
    const store = createMemoryStore({ a: [link] })
    const provider = { source: link.source, threadKeyOfRef: () => null }
    const allowed = (ref: string) =>
      localPostAllowed(store, provider, {
        botId: 'bot-1',
        sessionId: 'side',
        collaborationMail: true,
        ref
      })
    for (const ref of [
      'testchan:app:direct',
      'https://example.invalid/open?chat=%64irect',
      'testchan:raw:%64irect',
      'testchan:raw:app%3Adirect',
      '@PERSON',
      '@aLiCe'
    ]) {
      expect.soft(await allowed(ref), ref).toBe(false)
    }
    expect(await allowed('testchan:app:group')).toBe(true)
    expect(await allowed('testchan:raw:%zz')).toBe(true)
    expect(await allowed('https://example.invalid/open?chat=indirect')).toBe(true)
  })

  it('preserves owner aliases when a rebind supplies only a place', () => {
    const link = dmLink('main', 100)
    link.localDm = { ...link.localDm, ownerName: 'Alice' }
    const store = createMemoryStore({ a: [link], b: [] })
    writeChatLink(store, link, {
      ...dmLink('new', 200),
      worktreeId: folderWorkspaceKey('b'),
      localDm: { placeId: 'direct', ownerId: undefined }
    })
    expect([...allLinks(store)].map(({ link }) => link.localDm)).toEqual([
      { placeId: 'direct', ownerId: 'person', ownerName: 'Alice' }
    ])
  })

  it('requires a matching delivery for non-owner replies and posts except independent automation posts', async () => {
    const link = dmLink('main', 100)
    const store = createMemoryStore({ a: [link] })
    const provider = {
      source: link.source,
      threadKeyOfRef: (ref?: string) => (ref === 'message' ? link.externalId : null)
    }
    const target = { key: link, turnId: 1, worktreeId: 'a', place: 'DM', bot: link.bot }
    const request = { ...target, answerDeliveryId: 'd', routeKind: 'default_dm' as const }
    const input = { botId: 'bot-1', sessionId: 'side', ref: 'message', target }
    expect(localReplyAllowed(store, 'main', target)).toBe(false)
    expect(localReplyAllowed(store, 'side', request)).toBe(false)
    expect(localReplyAllowed(store, 'main', request)).toBe(true)
    expect(await localPostAllowed(store, provider, input)).toBe(false)
    expect(
      await localPostAllowed(store, provider, {
        ...input,
        sessionId: 'main',
        verb: 'reply',
        target: request
      })
    ).toBe(true)
    expect(
      await localPostAllowed(store, provider, { ...input, ref: '@person', target: null })
    ).toBe(false)
    expect(await localPostAllowed(store, provider, { ...input, automationRun: true })).toBe(true)
    expect(
      await localPostAllowed(store, provider, {
        ...input,
        target: { ...request, routeKind: 'explicit_target' }
      })
    ).toBe(true)
    expect(await localPostAllowed(store, provider, { ...input, ref: 'group' })).toBe(true)
    const old = createMemoryStore({ a: [{ ...link, localDm: undefined }] })
    expect(
      await localPostAllowed(old, provider, { ...input, target: null, collaborationMail: true })
    ).toBe(false)
    expect(
      await localPostAllowed(store, provider, {
        ...input,
        target: { ...request, routeKind: 'explicit_target', key: { ...link, externalId: 'other' } }
      })
    ).toBe(false)
  })
})
