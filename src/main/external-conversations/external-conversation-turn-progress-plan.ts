import type { AgentStatusIpcPayload } from '../../shared/agent-status/contracts/agent-status-ipc-payload'
import {
  CONNECTOR_TURN_ACTIVITY_LIMITS,
  type ConnectorTurnActivityStep
} from '../../shared/connectors/connector-turn-activity-contract'
import { connectorTurnActivityStepTitle } from '../../shared/connectors/connector-turn-activity-line'
import type { NativeChatTaskList } from '../../shared/native-chat/input/task-lists/native-chat-task-list'
import { nativeChatTaskListTool } from '../../shared/native-chat/input/task-lists/native-chat-task-list'

export type TurnPlanState = {
  steps?: ConnectorTurnActivityStep[]
  planCall?: string
  planRead?: number
}

function stepsOf(list: NativeChatTaskList | null): ConnectorTurnActivityStep[] | undefined {
  const steps = list?.tasks
    .slice(0, CONNECTOR_TURN_ACTIVITY_LIMITS.maxActivitySteps)
    .map((task) => ({
      title: connectorTurnActivityStepTitle(task.content),
      status:
        task.status === 'completed' || task.status === 'in_progress'
          ? task.status
          : ('pending' as const)
    }))
  return steps?.length ? steps : undefined
}

/** Reads a running turn's plan only when its status row shows the agent writing it. */
export class TurnPlanReader {
  private count = 0

  constructor(
    private readonly turnPlan?: (sessionId: string) => Promise<NativeChatTaskList | null>
  ) {}

  read(input: {
    paneKey: string
    sessionId: string
    turnId: number
    row: Pick<AgentStatusIpcPayload, 'toolName' | 'toolInput'>
    state: TurnPlanState
    current: () => boolean
    changed: () => void
  }): void {
    const { state, row } = input
    if (!this.turnPlan || !nativeChatTaskListTool(row.toolName ?? '')) {
      state.planCall = undefined
      return
    }
    const call = `${input.turnId}:${row.toolInput ?? ''}`
    if (state.planCall === call) {
      return
    }
    state.planCall = call
    const read = ++this.count
    state.planRead = read
    void this.turnPlan(input.sessionId)
      .then((list) => {
        if (list === null || state.planRead !== read || !input.current()) {
          return
        }
        state.steps = stepsOf(list)
        input.changed()
      })
      .catch(() => {})
  }
}
