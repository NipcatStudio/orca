import type { StructuredAgentSessionCloseWork } from '../../../native-chat/agent-session-wire/termination/structured-agent-session-close-work'
import type { StructuredAgentSessionEvictedBy } from '../../../native-chat/agent-session-wire/termination/structured-agent-session-stop-cause'
import type { OrcaRuntimeService } from '../../orca-runtime'

export type StructuredAgentSessionCloseOutcome = {
  stopped: boolean
  closeAttempted: boolean
  reason?: string
  /** The close cut a start whose acquire had not returned: true once that start has ended and its
   *  exit is proven, false when it ended without that proof. */
  whenStartEnds?: Promise<boolean>
}

export type StructuredSessionSurfaceRuntime = Pick<
  OrcaRuntimeService,
  | 'currentLocalStructuredSessionPresentation'
  | 'captureStructuredAgentSessionPresentation'
  | 'retireStructuredAgentSessionTabFromSnapshot'
  | 'removeCapturedStructuredSessionSavedTabs'
  | 'chatTabPersonOf'
  | 'chatTabPeople'
  | 'closeChatTabs'
>

export type StructuredSessionSurface = {
  tableId: string | null
  /** The teammate's own workspace it landed in: the host's tab is not this write's. */
  personList?: string
  presentation?: ReturnType<
    StructuredSessionSurfaceRuntime['captureStructuredAgentSessionPresentation']
  >
}

export type StructuredAgentSessionCloseOptions = {
  evictedBy: StructuredAgentSessionEvictedBy
  runtime?: StructuredSessionSurfaceRuntime
  surface?: StructuredSessionSurface | null
  afterClose?: () => void
  // Last word in the session lane before Stop.
  admitClose?: (work: StructuredAgentSessionCloseWork) => boolean
  /** With admitClose, an accepted person send after this cut-off keeps the chat open. */
  keepPersonInputAfter?: number
  /** Worker auto-release can close a held tab after its Keep open countdown. */
  closesHeldTab?: true
  /** Callers that handle bot handover on their own boundary (delete, Home `/new`, member close) skip it here. */
  skipBotHandover?: boolean
  /** The chat stops existing (it is deleted): its tab closes in every person's list. */
  chatGone?: true
}
