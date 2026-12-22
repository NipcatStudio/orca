import { describe, expect, it, vi } from 'vitest'
import { wakeReplyDrainers } from './connector-replies-filled'
import { LocalChannelRegistry } from './local-channel-registry'
import type { LocalChannelProvider } from '#shared/connectors/local-channel-contract'

function providerOf(source: string, drainReplies: () => void): LocalChannelProvider {
  return {
    source,
    descriptor: {
      source,
      displayName: source,
      capabilities: { outbox: true, leaveThread: false, askerImages: false, itemTopics: false },
      pluginKey: 'acme.channel'
    },
    status: async () => null,
    sendReply: async () => ({ ok: false, error: 'unused', status: null }),
    act: async () => ({ ok: false, refusal: 'connector_refused', message: 'unused' }),
    react: async () => ({ ok: false, error: 'unused' }),
    drainReplies
  }
}

describe('wakeReplyDrainers', () => {
  it('drains local channel outboxes and wakes every chat provider', () => {
    const called: string[] = []
    const registry = new LocalChannelRegistry()
    registry.register(providerOf('testchan', () => called.push('local')))

    wakeReplyDrainers({
      getLocalChannelRegistry: () => registry,
      parts: {
        bots: {
          getConnectorCloud: () => ({ repliesFilled: () => called.push('cloud') }),
          telegramHost: { repliesFilled: () => called.push('telegram') },
          larkHost: { repliesFilled: () => called.push('lark') },
          imessageHost: { repliesFilled: () => called.push('imessage') }
        }
      }
    })

    expect(called).toHaveLength(5)
    expect(called).toEqual(
      expect.arrayContaining(['local', 'cloud', 'telegram', 'lark', 'imessage'])
    )
  })

  it('keeps waking the other drainers when one rejects or throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const called: string[] = []
    try {
      wakeReplyDrainers({
        getLocalChannelRegistry: () => ({
          drainAllReplies: async () => {
            throw new Error('local drain failed')
          }
        }),
        parts: {
          bots: {
            getConnectorCloud: () => {
              throw new Error('cloud lookup failed')
            },
            telegramHost: {
              repliesFilled: () => {
                called.push('telegram')
                throw new Error('telegram wake failed')
              }
            },
            larkHost: { repliesFilled: () => called.push('lark') },
            imessageHost: { repliesFilled: () => called.push('imessage') }
          }
        }
      })
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(called).toEqual(['telegram', 'lark', 'imessage'])
    } finally {
      warn.mockRestore()
    }
  })
})
