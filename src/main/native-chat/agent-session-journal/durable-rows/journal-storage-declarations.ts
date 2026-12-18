import type { z } from 'zod'
import type { AgentSessionFailureFact } from '../../../../shared/agent-session/failures/agent-session-failure'
import type {
  AgentJournalRenderItem,
  AgentJournalSubmission
} from '../../../../shared/agent-session/journal/agent-session-journal-types'
import type { StorageDeclaresAll, UndeclaredStorageKeys } from './journal-storage-strict'
import type { storedFailureFact, storedItem, storedSubmission } from './journal-storage-schema'

export type StoredValuesAreDeclared = [
  StorageDeclaresAll<UndeclaredStorageKeys<AgentJournalRenderItem, z.output<typeof storedItem>>>,
  StorageDeclaresAll<
    UndeclaredStorageKeys<AgentJournalSubmission, z.output<typeof storedSubmission>>
  >,
  StorageDeclaresAll<
    UndeclaredStorageKeys<AgentSessionFailureFact, z.output<typeof storedFailureFact>>
  >
]
