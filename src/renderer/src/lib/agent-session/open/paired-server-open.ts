// Opening a worker this computer started on a paired server: whom to ask, and the notices that name that server.
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import {
  ensureLocalRuntimeId,
  readLocalRuntimeId
} from '@/runtime/hosts/capabilities/local-runtime-capabilities'
import { useAppStore } from '@/store/index'
import type { StructuredSessionOpenResult } from '../../../../../shared/agent-session/view/open-structured-agent-session'
import type { RuntimeClientTarget } from '../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { lastVerifiedRuntimeStatus } from '../../../../../shared/remote-runtime/host-status/runtime-host-status'
import type { StructuredSessionOpenFeedback } from './activate-ai-vault-structured-session'

export type PairedServerLookupOptions = {
  /** False on a hopped open so a cross-host open never chains past one hop. */
  allowHop?: boolean
  /** Override for this desktop's own local runtime ID (defaults to `readLocalRuntimeId()`). */
  localRuntimeId?: string | null
}

/** The target this desktop should ask when `owner` reports another paired server runs the party.
 *  Strict single-hop: never returns `owner`, and returns `undefined` when `allowHop` is false. */
export function pairedServerToAsk(
  result: StructuredSessionOpenResult,
  owner: RuntimeClientTarget,
  options?: PairedServerLookupOptions
): RuntimeClientTarget | undefined {
  if (
    options?.allowHop === false ||
    result.kind !== 'failed' ||
    result.failure.reason !== 'unknown' ||
    !result.failure.pairedServer
  ) {
    return undefined
  }
  if (owner.kind === 'local') {
    return { kind: 'environment', environmentId: result.failure.pairedServer }
  }
  const runtimeId = result.failure.pairedServerRuntimeId?.trim()
  if (!runtimeId) {
    // Older servers omit `pairedServerRuntimeId`; probe local once for 2-host boomerang.
    return { kind: 'local' }
  }
  const localRuntimeId =
    options && 'localRuntimeId' in options ? options.localRuntimeId : readLocalRuntimeId()
  if (localRuntimeId && runtimeId === localRuntimeId) {
    return { kind: 'local' }
  }
  const { runtimeEnvironments, runtimeStatusByEnvironmentId } = useAppStore.getState()
  const ownerEnv = runtimeEnvironments.find((env) => env.id === owner.environmentId)
  const ownerRuntimeId =
    lastVerifiedRuntimeStatus(runtimeStatusByEnvironmentId.get(owner.environmentId))?.runtimeId ??
    ownerEnv?.runtimeId
  if (ownerRuntimeId && ownerRuntimeId === runtimeId) {
    return undefined
  }
  const matched = runtimeEnvironments.find((env) => {
    if (env.id === owner.environmentId) {
      return false
    }
    const envRuntimeId =
      lastVerifiedRuntimeStatus(runtimeStatusByEnvironmentId.get(env.id))?.runtimeId ??
      env.runtimeId
    return envRuntimeId === runtimeId
  })
  if (matched) {
    return { kind: 'environment', environmentId: matched.id }
  }
  for (const [environmentId, entry] of runtimeStatusByEnvironmentId) {
    if (
      environmentId !== owner.environmentId &&
      !entry.snapshot?.retired &&
      lastVerifiedRuntimeStatus(entry)?.runtimeId === runtimeId
    ) {
      return { kind: 'environment', environmentId }
    }
  }
  return undefined
}

export function needsLocalRuntimeIdToResolvePairedServer(
  result: StructuredSessionOpenResult,
  owner: RuntimeClientTarget,
  allowHop = true
): boolean {
  return (
    allowHop &&
    owner.kind === 'environment' &&
    result.kind === 'failed' &&
    result.failure.reason === 'unknown' &&
    Boolean(result.failure.pairedServer) &&
    Boolean(result.failure.pairedServerRuntimeId?.trim()) &&
    readLocalRuntimeId() === null
  )
}

/** The server's name while this desktop is paired with it; null once it is not. Before the list
 *  of paired servers loads, its ID stands in, so the open still asks it. */
export function pairedServerName(environmentId: string): string | null {
  const { runtimeEnvironments, runtimeEnvironmentCatalogHydrated } = useAppStore.getState()
  const known = runtimeEnvironments.find((environment) => environment.id === environmentId)
  return known?.name ?? (runtimeEnvironmentCatalogHydrated ? null : environmentId)
}

export const pairedServerOpenText = {
  unpaired: (agent?: string) =>
    translate(
      'auto.lib.activateAiVaultStructuredSession.pairedServerUnpaired',
      "{{agent}} runs on a computer this Orca is no longer paired with, so it can't open it.",
      {
        agent:
          agent || translate('auto.lib.activateAiVaultStructuredSession.thisAgent', 'This agent')
      }
    ),
  unreachable: (server: string, agent?: string) =>
    translate(
      'auto.lib.activateAiVaultStructuredSession.pairedServerUnreachable',
      "Orca couldn't reach {{server}} to open {{agent}}.",
      {
        server,
        agent: agent || translate('auto.lib.activateAiVaultStructuredSession.theAgent', 'the agent')
      }
    ),
  gone: (server: string, agent?: string) =>
    translate(
      'auto.lib.activateAiVaultStructuredSession.pairedServerGone',
      '{{agent}} is no longer running on {{server}}.',
      {
        server,
        agent:
          agent || translate('auto.lib.activateAiVaultStructuredSession.thisAgent', 'This agent')
      }
    ),
  elsewhere: (server: string, agent?: string) =>
    translate(
      'auto.lib.activateAiVaultStructuredSession.pairedServerElsewhere',
      "{{agent}} runs on a computer paired with {{server}}, not with this one, so Orca can't open it here.",
      {
        server,
        agent:
          agent || translate('auto.lib.activateAiVaultStructuredSession.thisAgent', 'This agent')
      }
    )
}

/** The opener's notices for an open on a paired server: what can't be reached or is gone names that server. */
export function pairedServerOpenFeedback(
  base: StructuredSessionOpenFeedback,
  server: string,
  agent: string | undefined
): StructuredSessionOpenFeedback {
  return {
    ...base,
    unavailable: (name, context) =>
      context?.starting
        ? base.unavailable(name, context)
        : toast.error(pairedServerOpenText.unreachable(server, name || agent)),
    // The server answered and finds no chat or terminal for it.
    notLocated: (name) => toast.error(pairedServerOpenText.gone(server, name || agent)),
    terminalGone: () => toast.error(pairedServerOpenText.gone(server, agent))
  }
}

/** Opens on the paired server through `open`. A server no longer paired is never called, and one
 *  that can't be reached says so by name: neither leaves a Retry that can't succeed. */
export async function openOnPairedServer(
  environmentId: string,
  agent: string | undefined,
  base: StructuredSessionOpenFeedback,
  open: (
    host: RuntimeClientTarget,
    feedback: StructuredSessionOpenFeedback
  ) => Promise<StructuredSessionOpenResult>
): Promise<StructuredSessionOpenResult> {
  const server = pairedServerName(environmentId)
  const failed = { kind: 'failed', failure: { reason: 'unknown', beforeEffects: true } } as const
  if (!server) {
    toast.error(pairedServerOpenText.unpaired(agent))
    return failed
  }
  try {
    const opened = await open(
      { kind: 'environment', environmentId },
      pairedServerOpenFeedback(base, server, agent)
    )
    if (opened.kind !== 'terminal') {
      return opened
    }
    // A terminal the server names another computer for is on that server's own pairing, which this
    // desktop can't address; any other is the server's own.
    if (opened.environmentId) {
      toast.error(pairedServerOpenText.elsewhere(server, agent))
      return failed
    }
    return { ...opened, environmentId }
  } catch {
    // The call there failed before any answer, so nothing has said so yet.
    toast.error(pairedServerOpenText.unreachable(server, agent))
    return failed
  }
}

/** Resolves any deferred local-runtime check and follows a single cross-host hop, or presents the
 *  original failure when no hop target applies. */
export async function followPairedServerOpen(args: {
  result: StructuredSessionOpenResult
  origin: RuntimeClientTarget
  target?: RuntimeClientTarget
  deferredLocalIdCheck: boolean
  allowHop: boolean
  current: () => boolean
  agent: string | undefined
  base: StructuredSessionOpenFeedback
  presentOriginal: () => void
  open: (
    host: RuntimeClientTarget,
    feedback: StructuredSessionOpenFeedback
  ) => Promise<StructuredSessionOpenResult>
}): Promise<StructuredSessionOpenResult> {
  let hopTarget = args.target
  if (args.deferredLocalIdCheck) {
    if (!args.current()) {
      return { kind: 'superseded' }
    }
    await ensureLocalRuntimeId()
    if (!args.current()) {
      return { kind: 'superseded' }
    }
    hopTarget = pairedServerToAsk(args.result, args.origin, { allowHop: args.allowHop })
    if (!hopTarget) {
      args.presentOriginal()
      return args.result
    }
  }
  if (!hopTarget || !args.current()) {
    return hopTarget ? { kind: 'superseded' } : args.result
  }
  return openOnPairedTarget(
    hopTarget,
    args.origin,
    args.result,
    args.agent,
    args.base,
    args.open,
    args.presentOriginal
  )
}

/** Follows a single cross-host hop to either a paired server or local desktop, preserving legacy
 *  `notLocated` behavior when an older server lacked `pairedServerRuntimeId`. */
export async function openOnPairedTarget(
  target: RuntimeClientTarget,
  origin: RuntimeClientTarget,
  result: StructuredSessionOpenResult,
  agent: string | undefined,
  base: StructuredSessionOpenFeedback,
  open: (
    host: RuntimeClientTarget,
    feedback: StructuredSessionOpenFeedback
  ) => Promise<StructuredSessionOpenResult>,
  fallbackPresent: () => void
): Promise<StructuredSessionOpenResult> {
  if (target.kind === 'environment') {
    const opened = await openOnPairedServer(target.environmentId, agent, base, open)
    return opened.kind === 'terminal' && origin.kind === 'environment'
      ? { ...opened, target }
      : opened
  }
  const legacyFallback =
    origin.kind === 'environment' &&
    result.kind === 'failed' &&
    !result.failure.pairedServerRuntimeId?.trim()
  const localFeedback: StructuredSessionOpenFeedback = legacyFallback
    ? {
        ...base,
        unavailable: () => fallbackPresent(),
        hostCannotOpen: () => fallbackPresent()
      }
    : base
  try {
    const opened = await open(target, localFeedback)
    if (opened.kind === 'terminal') {
      return {
        ...opened,
        target: opened.environmentId
          ? { kind: 'environment', environmentId: opened.environmentId }
          : target
      }
    }
    return opened
  } catch {
    fallbackPresent()
    return { kind: 'failed', failure: { reason: 'unknown', beforeEffects: true } }
  }
}

/** A terminal this computer's host placed on a paired server, gone there, is named so; nothing here
 *  is looked up for it. */
export function pairedServerTerminalFeedback<T extends { gone?: () => void }>(
  feedback: T,
  host: RuntimeClientTarget,
  result: { environmentId?: string; target?: RuntimeClientTarget },
  agent: string | undefined
): T {
  const serverId = result.target
    ? result.target.kind === 'environment'
      ? result.target.environmentId
      : null
    : host.kind === 'local'
      ? (result.environmentId ?? null)
      : null
  const server = serverId ? pairedServerName(serverId) : null
  return server
    ? { ...feedback, gone: () => toast.error(pairedServerOpenText.gone(server, agent)) }
    : feedback
}
