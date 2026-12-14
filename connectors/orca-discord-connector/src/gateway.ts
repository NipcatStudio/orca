import { Events } from 'discord.js'
import { Problem } from './config.ts'
import type { Account } from './account.ts'

export function connect(primary: Account, token: string) {
  const { client } = primary.api
  const each = (action: (a: Account) => void) => {
    if (!primary.stopped) {
      for (const a of primary.forums.values()) {
        action(a)
      }
    }
  }
  client.on(Events.Error, (e) => primary.warn('gateway', e))
  client.on(Events.ShardError, (e) => primary.warn('gateway', e))
  client.on(Events.ShardDisconnect, () => primary.notify())
  client.on(Events.ShardResume, () => each((a) => a.run('resume', () => a.catchUp())))
  client.on(Events.ClientReady, () => {
    primary.log(`[discord-bot] Gateway ready (${primary.forums.size} forum(s)).`)
    primary.notify()
    each((a) => a.run('startup', () => a.catchUp(true)))
    if (!primary.interval && !primary.stopped) {
      primary.interval = setInterval(
        () =>
          each((a) =>
            a.run('reconcile', async () => {
              await a.inbox.clear(undefined, Date.now() - 600000)
              await a.sync()
            })
          ),
        300000
      )
    }
  })
  client.on(Events.MessageCreate, (m) => {
    const a =
      (m.channel.isThread() && m.channel.parentId && primary.forums.get(m.channel.parentId)) ||
      primary
    a.run('receive', () => a.inbox.receive(m))
  })
  client.on(Events.InteractionCreate, (i) => {
    if (
      primary.stopped ||
      !(i.isButton() || i.isStringSelectMenu()) ||
      !i.customId.startsWith('orca:')
    ) {
      return
    }
    void primary.click(i).catch((e) => primary.warn('decision', e))
  })
  void client
    .login(token)
    .catch(() => primary.warn('login', new Problem('Check Bot Token and Message Content Intent.')))
}
