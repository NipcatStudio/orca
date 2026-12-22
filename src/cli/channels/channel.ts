// `orca channel <source> <verb>`: any locally hosted channel, through the same `connector.act`
// route the Bot's own replies use. Nothing here names a channel: the source and the verb are the
// bot's arguments, and the channel the ref belongs to validates its own payloads.
import { readInjectedAgentSessionId } from '../../shared/agent-session/lifecycle/launch/agent-session-caller-env'
import type {
  ConnectorActionArgs,
  ConnectorActionVerb
} from '../../shared/connector-action-contract'
import { ConnectorActionArgs as ConnectorActionArgsSchema } from '../../shared/connector-action-contract'
import { LOCAL_CHANNEL_SOURCE_PATTERN } from '../../shared/connectors/local-channel-contract'
import { getOptionalStringFlag, getRequiredStringFlag } from '../arguments/flags'
import { readTextOrFileFlag } from '../arguments/command-body-input'
import type { CommandHandler, HandlerContext } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'

const ACT_TIMEOUT_MS = 180_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const NOT_BOT_SESSION_MESSAGE =
  "This isn't a bot's chat. `orca channel` acts as a bot: run it from a bot's chat or one of its automation runs."

/** The verbs a channel may be asked for; each channel refuses the ones it does not do. */
const CHANNEL_VERBS: readonly ConnectorActionVerb[] = [
  'capabilities',
  'find',
  'read',
  'check',
  'post',
  'attach',
  'react',
  'edit',
  'pin',
  'delete'
]

/** Words this CLI uses for a verb; a channel's own word maps to the shared action. */
const VERB_ALIASES: Readonly<Record<string, ConnectorActionVerb>> = {
  status: 'capabilities',
  'card-update': 'edit'
}

function requireBotSessionId(): string {
  const sessionId = readInjectedAgentSessionId()
  if (!sessionId) {
    throw new RuntimeClientError('not_a_bot_session', NOT_BOT_SESSION_MESSAGE)
  }
  return sessionId
}

/** The shared verb a channel's word names; an unknown one is a mistake, listed with what it may be. */
function connectorVerb(word: string): ConnectorActionVerb {
  const verb = VERB_ALIASES[word] ?? word
  const known = CHANNEL_VERBS.find((candidate) => candidate === verb)
  if (!known) {
    throw new RuntimeClientError(
      'invalid_argument',
      `Unknown channel verb "${word}". Use one of: ${CHANNEL_VERBS.join(', ')}.`
    )
  }
  return known
}

async function readCardFile(
  context: HandlerContext,
  source: string
): Promise<Partial<Pick<ConnectorActionArgs, 'nativeCard'>>> {
  const cardPath = getOptionalStringFlag(context.flags, 'card-file')
  if (!cardPath) {
    return {}
  }
  const raw = await readTextOrFileFlag(context.flags, context.cwd, 'card', true)
  if (raw === undefined) {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new RuntimeClientError(
      'invalid_card',
      `Invalid card JSON: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  if (!isRecord(parsed)) {
    throw new RuntimeClientError('invalid_card', 'A channel card must be an object.')
  }
  // A channel's own card: it validates the payload, and names the format it reads.
  return {
    nativeCard: {
      format: getOptionalStringFlag(context.flags, 'card-format') ?? source,
      payload: parsed
    }
  }
}

async function channelArgs(context: HandlerContext, source: string): Promise<ConnectorActionArgs> {
  const text = await readTextOrFileFlag(context.flags, context.cwd, 'text', false)
  const emoji = getOptionalStringFlag(context.flags, 'emoji')
  const limit = getOptionalStringFlag(context.flags, 'limit')
  const before = getOptionalStringFlag(context.flags, 'before')
  const remove = context.flags.get('remove') === true
  const card = await readCardFile(context, source)
  const args: Record<string, unknown> = {
    ...(text !== undefined ? { text } : {}),
    ...(emoji !== undefined ? { emoji } : {}),
    ...(limit !== undefined ? { limit: Number(limit) } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(remove ? { remove: true } : {}),
    ...card
  }
  const parsed = ConnectorActionArgsSchema.safeParse(args)
  if (!parsed.success) {
    throw new RuntimeClientError(
      'invalid_argument',
      parsed.error.issues.map((issue) => issue.message).join('; ')
    )
  }
  return parsed.data
}

export const CHANNEL_HANDLERS: Record<string, CommandHandler> = {
  channel: async (context) => {
    const source = getRequiredStringFlag(context.flags, 'source')
    if (!LOCAL_CHANNEL_SOURCE_PATTERN.test(source)) {
      throw new RuntimeClientError(
        'invalid_argument',
        `"${source}" isn't a channel id: a lower-case letter, then letters, digits, _ or -.`
      )
    }
    const verb = connectorVerb(getRequiredStringFlag(context.flags, 'verb'))
    const sessionId = requireBotSessionId()
    const ref =
      getOptionalStringFlag(context.flags, 'ref') ??
      (verb === 'capabilities' ? `${source}:status` : undefined)
    if (ref === undefined) {
      throw new RuntimeClientError('invalid_argument', 'Missing --ref: the place or message.')
    }
    const params = {
      sessionId,
      localChannel: source,
      verb,
      ref,
      args: await channelArgs(context, source)
    }
    type ActAnswer = { ok: true; result: unknown } | { ok: false; refusal: string; message: string }
    const answer = await context.client.call<ActAnswer>('connector.act', params, {
      timeoutMs: ACT_TIMEOUT_MS
    })
    if (!answer.result.ok) {
      throw new RuntimeClientError(answer.result.refusal, answer.result.message)
    }
    printResult(answer, context.json, (value) =>
      value.ok ? JSON.stringify(value.result) : value.message
    )
  }
}
