import { externalSyncFlag } from './bot-external-sync'
import type { CommandHandler } from '../dispatch/dispatch'
import { getOptionalStringFlag, getRequiredStringFlag } from '../arguments/flags'
import { printResult } from '../output/command-result-output'
import { callerChat } from '../automations/automation-caller-chat'
import { readTextOrFileFlag } from '../arguments/command-body-input'
import { callBots, findBot } from './bot'
import { RuntimeClientError } from '../runtime/connection/types'
import type { BotLaneView } from '../../shared/bots/bot-lanes'

export const BOT_LANE_HANDLERS: Record<string, CommandHandler> = {
  'bot lanes': async ({ flags, client, json }) => {
    const selector = getOptionalStringFlag(flags, 'bot')
    const result = await callBots<{ lanes: BotLaneView[] }>(client, 'bots.lanes', {
      ...callerChat(),
      ...(selector ? { botId: (await findBot(client, selector)).id } : {})
    })
    printResult(
      {
        ...result,
        result: {
          lanes: result.result.lanes.map((lane) => ({
            ...lane,
            externalSyncDefault: lane.externalSyncDefault ?? false
          }))
        }
      },
      json,
      ({ lanes }) =>
        lanes
          .map((lane) => {
            const drift =
              lane.matchesDefaults === false && lane.activeAgent
                ? `\tEngine drift: live ${lane.activeAgent}${lane.activeModel ? ` (${lane.activeModel})` : ''} != default ${lane.defaults?.agent ?? 'bot'}${lane.defaults?.model ? ` (${lane.defaults.model})` : ''}`
                : ''
            return `${lane.slug}\t${lane.name}\t${lane.state}\t${lane.activeWorkerCount ?? 0} workers\t${lane.openItemCount ?? 0} open items\t${lane.purpose}${lane.externalSyncDefault ? '\tExternal sync on' : ''}${drift}`
          })
          .join('\n')
    )
  },
  ...Object.fromEntries(
    ['create', 'update', 'reset', 'archive'].map((action) => {
      const handler: CommandHandler = async ({ flags, client, json, cwd }) => {
        if (flags.has('handover') && flags.has('no-handover')) {
          throw new RuntimeClientError('invalid_argument', 'Pass --handover or --no-handover.')
        }
        const selector = getOptionalStringFlag(flags, 'bot')
        const defaults = Object.fromEntries(
          [
            ['agent', 'agent'],
            ['model', 'model'],
            ['effort', 'effort'],
            ['repoId', 'repo'],
            ['worktreeSelector', 'worktree']
          ].flatMap(([key, flag]) => {
            const value = getOptionalStringFlag(flags, flag!)
            return value ? [[key, value]] : []
          })
        )
        const result = await callBots(client, `bots.lane.${action}`, {
          ...callerChat(),
          ...(selector ? { botId: (await findBot(client, selector)).id } : {}),
          ...externalSyncFlag(flags, 'lane'),
          slug: getRequiredStringFlag(flags, 'slug'),
          name: getOptionalStringFlag(flags, 'name'),
          purpose: getOptionalStringFlag(flags, 'purpose'),
          charter: await readTextOrFileFlag(flags, cwd, 'charter', false),
          ...(Object.keys(defaults).length ? { defaults } : {}),
          fromChat: getOptionalStringFlag(flags, 'from-chat'),
          ...(flags.has('keep-chat-agent') ? { keepChatAgent: true } : {}),
          migrateOpenItems: flags.has('migrate-open-items'),
          ...(flags.has('reset-if-changed') ? { resetIfChanged: true } : {}),
          ...(flags.has('handover')
            ? { handover: true }
            : flags.has('no-handover')
              ? { handover: false }
              : {})
        })
        printResult(result, json, () => `Lane ${action} completed.`)
      }
      return [`bot lane ${action}`, handler]
    })
  )
}
