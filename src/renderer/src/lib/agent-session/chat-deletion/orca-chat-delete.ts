// Delete chat, the one flow every chat row's menu uses: the host that owns the chat deletes it.
import { useCallback } from 'react'
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'
import { useConfirmationDialog } from '@/components/dismiss/confirmation/confirmation-dialog-context'
import { persistConfirmationSkipPreference } from '@/components/dismiss/confirmation/confirmation-skip-preference'
import { selectExecutionHostDisplayLabel } from '@/runtime/hosts/display/execution-host-display-label'
import { runtimeEnvironmentSupportsCapability } from '@/runtime/rpc/compatibility/runtime-capability-proof'
import { ipcOrRuntimeTargetForHostId } from '@/runtime/rpc/targets/runtime-client-target'
import {
  getRuntimeEnvironmentRevision,
  resolveContinuedRuntimeEnvironmentRevision
} from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { callStructuredAgentSession } from '@/runtime/native-chat/requests/structured-agent-session-call'
import { lastVerifiedRuntimeStatus } from '../../../../../shared/remote-runtime/host-status/runtime-host-status'
import { useRuntimeHostStatusSelector } from '@/store/slices/runtime-status/views/use-runtime-status-view'
import { useAppStore } from '@/store'
import {
  parseRoutableExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import {
  AGENT_SESSION_DELETE_RUNTIME_CAPABILITY,
  orcaChatDeleteRefusalText,
  type OrcaChatDeleteResult
} from '../../../../../shared/agent-session/chat-deletion/orca-chat-delete'

export type OrcaChatDeleteTarget = {
  /** The host that owns the chat's store. */
  hostId: ExecutionHostId
  sessionId: string
  /** The pairing that listed the chat (Session History's row); else the current one when asked. */
  pairingRevision?: number
}

const SETTINGS_SECTION_ID = 'general-skip-delete-chat-confirm'

function runtimeEnvironmentOf(hostId: ExecutionHostId): string | null {
  const host = parseRoutableExecutionHostId(hostId)
  return host?.kind === 'runtime' ? host.environmentId : null
}

function hostUpdateReason(hostLabel: string, t: Translate = translate): string {
  return t('chats.delete.updateHost', 'Update {{host}} to delete chats', { host: hostLabel })
}

/** A group room's chats carry the room's messages, so Session History doesn't delete them. */
export function orcaChatGroupDeleteReason(t: Translate = translate): string {
  return orcaChatDeleteRefusalText(t, 'group')
}

/** Why the host can't delete chats: an older paired server. Null while unknown, so a click asks. */
export function useOrcaChatDeleteHostReason(hostId: ExecutionHostId): string | null {
  const environmentId = runtimeEnvironmentOf(hostId)
  const label = useAppStore((s) => selectExecutionHostDisplayLabel(s, hostId))
  const lacksDelete = useRuntimeHostStatusSelector(environmentId, (entry) => {
    const capabilities = environmentId ? lastVerifiedRuntimeStatus(entry)?.capabilities : null
    return capabilities ? !capabilities.includes(AGENT_SESSION_DELETE_RUNTIME_CAPABILITY) : false
  })
  return lacksDelete ? hostUpdateReason(label) : null
}

type OrcaChatDeleteHost = {
  callTarget: NonNullable<ReturnType<typeof ipcOrRuntimeTargetForHostId>>
  hostLabel: string | null
  pairingRevision: number | undefined
}

/** The host's call target with its pairing pinned before any prompt (a re-pair while it is open must
 *  not receive the delete); null, having said why, when the host can't delete chats. */
async function resolveOrcaChatDeleteHost(
  hostId: ExecutionHostId,
  continuedRevision?: number
): Promise<OrcaChatDeleteHost | null> {
  const environmentId = runtimeEnvironmentOf(hostId)
  const hostLabel = environmentId
    ? selectExecutionHostDisplayLabel(useAppStore.getState(), hostId)
    : null
  const callTarget = ipcOrRuntimeTargetForHostId(hostId)
  if (!callTarget) {
    return null
  }
  const pairingRevision = environmentId
    ? continuedRevision !== undefined
      ? resolveContinuedRuntimeEnvironmentRevision(environmentId, continuedRevision)
      : getRuntimeEnvironmentRevision(environmentId)
    : undefined
  if (environmentId && pairingRevision === undefined) {
    // No pairing to pin (the row's was replaced by another machine, or none is known yet).
    toast.error(translate('chats.delete.failed', "Couldn't delete the chat"))
    return null
  }
  if (
    environmentId &&
    hostLabel &&
    !(await runtimeEnvironmentSupportsCapability(
      environmentId,
      AGENT_SESSION_DELETE_RUNTIME_CAPABILITY
    ).catch(() => true))
  ) {
    toast.error(hostUpdateReason(hostLabel))
    return null
  }
  return { callTarget, hostLabel, pairingRevision }
}

/** Deletes one chat on a resolved host: true once it is gone, else the refusal (no toast). */
async function deleteOrcaChatOnHost(
  host: OrcaChatDeleteHost,
  sessionId: string
): Promise<true | string> {
  try {
    const result = await callStructuredAgentSession<OrcaChatDeleteResult>(
      host.callTarget,
      'agentSession.delete',
      { sessionId },
      host.pairingRevision !== undefined
        ? { expectedEnvironmentPairingRevision: host.pairingRevision }
        : {}
    )
    // Not found: another delete got there first, so the chat is gone all the same.
    if (result.outcome === 'deleted' || result.reason === 'not-found') {
      return true
    }
    return orcaChatDeleteRefusalText(translate, result.reason)
  } catch {
    return translate('chats.delete.failed', "Couldn't delete the chat")
  }
}

/** Confirms, unless the owner chose not to be asked, then deletes on the chat's host. True once deleted. */
export function useDeleteOrcaChat(): (target: OrcaChatDeleteTarget) => Promise<boolean> {
  const confirm = useConfirmationDialog()
  return useCallback(
    async (target) => {
      const state = useAppStore.getState()
      const host = await resolveOrcaChatDeleteHost(target.hostId, target.pairingRevision)
      if (!host) {
        return false
      }
      const { hostLabel } = host
      if (!state.settings?.skipDeleteChatConfirm) {
        const confirmed = await confirm({
          title: translate('chats.delete.title', 'Delete this chat?'),
          description: hostLabel
            ? translate(
                'chats.delete.descriptionHost',
                "Removes this chat from {{host}}. This can't be undone.",
                { host: hostLabel }
              )
            : translate('chats.delete.undone', "This can't be undone."),
          confirmLabel: translate('chats.delete.action', 'Delete'),
          confirmVariant: 'destructive',
          dontAskAgain: {
            onConfirmed: () =>
              persistConfirmationSkipPreference({
                updates: { skipDeleteChatConfirm: true },
                settingsSectionId: SETTINGS_SECTION_ID,
                // The throwing write, so a failed save says so instead of claiming it.
                updateSettings: state.updateSettingsOrThrow,
                openSettingsPage: state.openSettingsPage,
                openSettingsTarget: state.openSettingsTarget
              })
          }
        })
        if (!confirmed) {
          return false
        }
      }
      const outcome = await deleteOrcaChatOnHost(host, target.sessionId)
      if (outcome === true) {
        return true
      }
      toast.error(outcome)
      return false
    },
    [confirm]
  )
}

export type OrcaChatsDeleteAsk = { title: string; description: string; confirmLabel: string }

/** One confirmation for many chats on one host (always asked: a bulk delete is never skipped), then
 *  each deleted in turn. Resolves how many went; one toast names any that didn't. */
export function useDeleteOrcaChats(): (
  hostId: ExecutionHostId,
  sessionIds: readonly string[],
  ask: OrcaChatsDeleteAsk
) => Promise<number> {
  const confirm = useConfirmationDialog()
  return useCallback(
    async (hostId, sessionIds, ask) => {
      if (sessionIds.length === 0) {
        return 0
      }
      const host = await resolveOrcaChatDeleteHost(hostId)
      if (!host) {
        return 0
      }
      const confirmed = await confirm({
        title: ask.title,
        description: ask.description,
        confirmLabel: ask.confirmLabel,
        confirmVariant: 'destructive'
      })
      if (!confirmed) {
        return 0
      }
      let deleted = 0
      let refusal: string | null = null
      for (const sessionId of sessionIds) {
        const outcome = await deleteOrcaChatOnHost(host, sessionId)
        if (outcome === true) {
          deleted += 1
        } else {
          if (refusal === null) {
            refusal = outcome
          }
        }
      }
      if (refusal !== null) {
        toast.error(refusal)
      }
      return deleted
    },
    [confirm]
  )
}
