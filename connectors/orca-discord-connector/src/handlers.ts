import type { ChannelWorkerMethod } from 'orca/worker'
import type { Runtime } from './main.ts'
import type { Account } from './account.ts'
import { act, externalOf, image, react, sendReply, type Params } from './actions.ts'
import { diagnostic, source } from './config.ts'
import { record, text } from './messages.ts'
export type Handler = (p: Params, raw: unknown) => unknown
export function handlers(runtime: Runtime) {
  const byExternal = (ext: string) =>
    [...runtime.accounts.values()].find((a) => ext.startsWith(`${a.key}:`))
  const byRef = (value: string) =>
    [...runtime.accounts.values()].find((a) => a.api.state.lookup(value))
  const perform = async (p: Params, op: string, run: (a: Account) => Promise<unknown>) => {
    const a = p.botId ? runtime.accounts.get(text(p.botId)) : byExternal(externalOf(p))
    try {
      if (!a || a.stopped || (op === 'sendReply' && !a.api.client.isReady())) {
        throw new Error('Disconnected')
      }
      return await a.serial.run(() => run(a))
    } catch (e) {
      const fail = a ? a.warn(op, e) : diagnostic(op, e)
      return op === 'act' ? { ok: false, refusal: 'connector_refused', message: fail.error } : fail
    }
  }
  return {
    status: (p) => {
      const bot = text(p.botId)
      const a = bot ? runtime.accounts.get(bot) : runtime.accounts.values().next().value
      const status = runtime.status(bot)
      return {
        ...status,
        source,
        appId: a?.api.client.user?.id ?? '',
        hasSecret: !!a,
        encryptedStorage: !!a,
        whitelistedChats: a ? 1 : 0,
        wsConnected: status.connected,
        allowProactiveWrites: a?.api.config.allowWrites ?? false,
        readOnlyMode: !a?.api.config.allowWrites
      }
    },
    statusSummary: (p) => runtime.status(text(p.botId)),
    sendReply: (p) => perform(p, 'sendReply', (a) => sendReply(a.inbox, p)),
    act: (p) =>
      ['status', 'capabilities'].includes(text(p.verb))
        ? { ok: true, result: { status: runtime.status(text(p.botId)) } }
        : perform(p, 'act', async (a) => ({
            ok: true,
            result: await act(a.inbox, p, a.summary())
          })),
    react: (p) => perform(p, 'react', (a) => react(a.inbox, p)),
    downloadAskerImage: (p) => perform(p, 'image', (a) => image(a.inbox, p)),
    threadKeyOfRef: (p) =>
      byRef(text(p.messageRef).split('/')[0])?.api.state.lookup(text(p.messageRef).split('/')[0])
        ?.external ?? null,
    wakingMessageRef: (p) => byExternal(externalOf(p))?.api.state.waking(externalOf(p)) ?? null,
    canLeaveThread: (p) => byExternal(externalOf(p))?.api.state.route(externalOf(p))?.thread === 1,
    threadMuteChanged: (p) => {
      const a = byExternal(externalOf(p))
      const r = a?.api.state.route(externalOf(p))
      if (a && r) {
        a.api.state.set(`mute:${r.channel}`, p.muted ? '1' : '0')
      }
    },
    settingsInvoke: (p) =>
      runtime.settings(text(p.action), { ...record(p.params), botId: p.botId }),
    botsChanged: () => {
      runtime.schedule()
      if (runtime.coreSync) {
        const updates = [...runtime.accounts.values()].map((account) =>
          account.run('lane change', () => account.sync(undefined, true))
        )
        runtime.notifyItemsAfter(updates)
      }
    },
    itemsChanged: (p, raw) => {
      const updates = []
      const items = Array.isArray(raw) ? raw : Array.isArray(p.items) ? p.items : []
      for (const [bot, a] of runtime.accounts) {
        const uids = items
          .map(record)
          .filter((x) => !x.ownerBotId || x.ownerBotId === bot)
          .map((x) => text(x.uid))
          .filter(Boolean)
        if (uids.length) {
          updates.push(a.run('item change', () => a.sync(uids)))
        }
      }
      runtime.notifyItemsAfter(updates)
    },
    drainReplies: () => runtime.schedule(0),
    seamEvent: (p) => {
      const a = byExternal(externalOf(p))
      a?.run('seam event', () => a.event(p))
    },
    outboxSettled: (p) => {
      const external = text(p.externalId) || externalOf(p)
      const a = byExternal(external)
      a?.run('outbox', async () => {
        await a.inbox.clear(external)
        await a.api.progress?.clear(external)
        await runtime.orca.host.call('channel.seam.leaveLines', {
          source,
          externalId: external,
          kind: 'reply'
        })
      })
    },
    stop: () => runtime.close()
  } satisfies Record<ChannelWorkerMethod, Handler>
}
