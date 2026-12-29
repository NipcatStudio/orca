import {
  formatOrcaSessionAddress,
  isOrcaSessionId,
  type OrcaSessionId
} from '#shared/agent-session/identity/orca-session-address'
import Database from '../../sqlite/sync-database'
import {
  DISPATCH_LINKS_CREATED_BY_PANES_SQL,
  DISPATCH_LINKS_CREATED_BY_SESSIONS_SQL,
  dispatchLinkRows
} from '../../runtime/orchestration/db/dispatch-context/dispatch-links-by-id'
import { currentRunCoordinatorOrcaSessionIdSql } from '../../runtime/orchestration/db/runs/run-coordinator-orca-session'
import { BotDispatchPlacement } from '../work/bot-chat-dispatches'

const DIRECT_DEBT = `SELECT 1 FROM json_each(?) AS address WHERE
  EXISTS (SELECT 1 FROM messages WHERE to_handle = address.value AND read = 0)
  OR EXISTS (SELECT 1 FROM open_bot_requests WHERE from_handle = address.value)
  LIMIT 1`

const RUN_DEBT = `SELECT 1 FROM runs r
  WHERE r.legacy = 0 AND r.coordinator_orca_session_id IN (SELECT value FROM json_each(?))
  AND ${currentRunCoordinatorOrcaSessionIdSql('r')} IS NOT NULL AND (
    EXISTS (SELECT 1 FROM dispatch_contexts WHERE run_id = r.id AND status IN ('pending', 'dispatched'))
    OR EXISTS (SELECT 1 FROM remote_dispatches WHERE run_id = r.id AND status IN ('pending', 'dispatched') AND task_settled_here = 0)
    OR EXISTS (SELECT 1 FROM remote_run_links l JOIN remote_placements rp ON rp.conversation_id = l.conversation_id WHERE l.run_id = r.id AND l.state = 'open' AND rp.state = 'reserved')
    OR EXISTS (SELECT 1 FROM tasks WHERE run_id = r.id AND status IN ('pending', 'ready', 'dispatched', 'blocked'))
    OR EXISTS (SELECT 1 FROM decision_gates WHERE run_id = r.id AND status = 'pending')
    OR EXISTS (SELECT 1 FROM messages WHERE to_handle = 'run:' || r.id AND read = 0 AND delivery_contract = 'current_delivery')
    OR EXISTS (SELECT 1 FROM question_threads WHERE run_id = r.id AND status = 'pending')
    OR EXISTS (SELECT 1 FROM remote_owned_questions WHERE run_id = r.id AND ended IS NULL)
    OR EXISTS (SELECT 1 FROM open_bot_requests WHERE from_handle = 'run:' || r.id)
  ) LIMIT 1`

function readSnapshot<Result>(path: string, read: (db: Database.Database) => Result): Result {
  if (!path || path === ':memory:') {
    throw new Error('Archive requires a file-backed orchestration database')
  }
  const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 5000 })
  try {
    db.exec('BEGIN')
    try {
      return read(db)
    } finally {
      db.exec('ROLLBACK')
    }
  } finally {
    db.close()
  }
}

export function archiveCoordinators(path: string): OrcaSessionId[] {
  return readSnapshot(path, (db) =>
    db
      .prepare(
        'SELECT DISTINCT coordinator_orca_session_id AS id FROM runs WHERE coordinator_orca_session_id IS NOT NULL'
      )
      .all()
      .flatMap(({ id }) => (typeof id === 'string' && isOrcaSessionId(id) ? [id] : []))
  )
}

export function archiveHasDebt(
  path: string,
  sessionIds: readonly OrcaSessionId[],
  dispatchRoots: readonly string[]
): boolean {
  return readSnapshot(path, (db) => {
    const handles = sessionIds.map((id) => formatOrcaSessionAddress(id))
    if (
      db.prepare(DIRECT_DEBT).get(JSON.stringify(handles)) ||
      db.prepare(RUN_DEBT).get(JSON.stringify(sessionIds))
    ) {
      return true
    }
    if (!dispatchRoots.length) {
      return false
    }
    const placement = new BotDispatchPlacement(
      (id) => id,
      () => null,
      { orcaSessionIds: [...dispatchRoots], paneKeys: [] }
    )
    placement.walk({
      dispatches: {
        listDispatchLinksCreatedByAny: ({ orcaSessionIds, paneKeys }) =>
          dispatchLinkRows([
            ...(orcaSessionIds.length
              ? db
                  .prepare(DISPATCH_LINKS_CREATED_BY_SESSIONS_SQL)
                  .all(JSON.stringify(orcaSessionIds))
              : []),
            ...(paneKeys.length
              ? db.prepare(DISPATCH_LINKS_CREATED_BY_PANES_SQL).all(JSON.stringify(paneKeys))
              : [])
          ])
      }
    })
    return placement.dispatches().some((dispatch) => !dispatch.settled)
  })
}
