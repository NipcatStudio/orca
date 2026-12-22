import { expect, it, vi } from 'vitest'
import type { ConnectorActionArgs } from '#shared/connector-action-contract'
import { chatPaneKey } from '../../../external-conversations/external-conversation-chat'
import { connectorPostAttempts } from '../../../external-conversations/connector-post-attempts'
import { LocalChannelRegistry } from '../../../external-conversations/local-channel-registry'
import { actAsBot } from './connectors/connector-act'

vi.mock('../../../bots/chats/bot-session-tabs', () => ({ botOfSession: () => ({ id: 'bot-1' }) }))

it('keeps rich replies on the waking local channel and counts only possible posts', async () => {
  const key = { source: 'testchan', externalId: 'direct' }
  const sessionId = 'local-rich-reply'
  const registry = new LocalChannelRegistry()
  const release = registry.register({
    source: key.source,
    status: async () => null,
    sendReply: async () => ({ ok: false, error: 'unsupported', status: 400 }),
    react: async () => ({ ok: false, error: 'unsupported' }),
    act: async ({ args, answerDeliveryId }) => {
      if (args.text === 'refuse') {
        return { ok: false, refusal: 'connector_refused', message: 'refused' }
      }
      return { ok: true, result: { answerDeliveryId, args } }
    }
  })
  const target = {
    key,
    turnId: 1,
    place: 'DM',
    answerDeliveryId: 'wake',
    routeKind: 'default_dm',
    bot: { kind: 'bot-lane', botId: 'bot-1' }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only the runtime services used by a local reply.
  const context = {
    runtime: {
      getLocalChannelRegistry: () => registry,
      parts: {
        bots: {
          records: { enabled: () => true },
          lookAround: { botOfTidyUp: () => null, botOfLook: () => null },
          getExternalConversationSeam: () => ({ replyTarget: () => target }),
          getConnectorCloud: () => null
        },
        host: {
          requireStore: () => ({
            getRepos: () => [],
            getAllWorktreeMeta: () => ({}),
            getFolderWorkspaces: () => [
              {
                id: 'home',
                externalConversations: [
                  {
                    ...key,
                    sessionId,
                    agent: 'codex',
                    paneKey: chatPaneKey(sessionId),
                    createdAt: 1,
                    bot: { ...target.bot, laneId: 'router' }
                  }
                ]
              }
            ]
          })
        }
      }
    }
  } as unknown as Parameters<typeof actAsBot>[1]
  const reply = (args: ConnectorActionArgs) => actAsBot({ sessionId, verb: 'reply', args }, context)
  const posted = () => connectorPostAttempts.since(chatPaneKey(sessionId), 0, undefined, 'direct')
  try {
    await reply({ upload: { name: 'report.pdf', size: 42 }, stage: true, postId: 'slot' })
    expect(posted()).toBe(false)
    expect(await reply({ text: 'refuse', postId: 'refused' })).toMatchObject({ ok: false })
    expect(posted()).toBe(false)
    for (const args of [
      { files: ['slot'], postId: 'file' },
      {
        card: { title: 'Done', blocks: [{ type: 'text' as const, text: 'Ready' }] },
        postId: 'card'
      },
      { text: 'Ready?', choices: ['Yes', 'No'], postId: 'buttons' }
    ]) {
      expect(await reply(args)).toEqual({
        ok: true,
        result: { answerDeliveryId: 'wake', args, place: 'DM' }
      })
      expect(posted()).toBe(true)
    }
    target.answerDeliveryId = ''
    await expect(reply({ files: ['slot'] })).rejects.toMatchObject({ code: 'connector_refused' })
  } finally {
    release()
  }
})
