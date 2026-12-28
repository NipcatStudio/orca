import type { CommandHandler } from '../dispatch/dispatch'
import { inspect } from './inspect'
import { ensure } from './ensure'
import { peek } from './evidence'

export const handlers: Record<string, CommandHandler> = {
  'nipcat dispatch inspect': async (ctx) => {
    process.stdout.write(`${JSON.stringify(await inspect(ctx))}\n`)
  },
  'nipcat dispatch ensure': async (ctx) => {
    const result = await ensure(ctx)
    process.stdout.write(`${JSON.stringify(result)}\n`)
    if (
      !['dispatched', 'continued', 'started_fresh', 'accepted_not_ready'].includes(result.outcome)
    ) {
      process.exitCode = 1
    }
  },
  'nipcat evidence peek': async (ctx) => {
    process.stdout.write(await peek(ctx))
  }
}
