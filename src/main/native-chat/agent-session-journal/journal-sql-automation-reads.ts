import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { getStructuredAgentSessionHost } from '../agent-session-wire/host/structured-agent-session-registry'
import { journalDatabasePath, journalDomainDatabasePath } from './database/journal-host-database'
import type {
  JournalSqlDatabaseRead,
  JournalSqlDatabaseReadResult
} from './chat-reads/journal-sql-database-read-types'
import { JournalSqlReaderPool } from './journal-sql-reader-pool'

let standaloneReaderWorkerPathOverride: string | undefined

export function setJournalStandaloneReaderWorkerPathForTests(workerPath: string | undefined): void {
  standaloneReaderWorkerPathOverride = workerPath
}

export function hostJournalStateDirectory(
  host: ReturnType<typeof getStructuredAgentSessionHost>
): string | null {
  const deps: unknown = host && 'deps' in host ? host.deps : null
  const journalDb =
    deps && typeof deps === 'object' && 'journalDatabase' in deps ? deps.journalDatabase : null
  const dir =
    journalDb && typeof journalDb === 'object' && 'stateDirectory' in journalDb
      ? journalDb.stateDirectory
      : null
  return typeof dir === 'string' && dir.length > 0 ? dir : null
}

export async function hasJournalDomainDatabaseFile(
  stateDirectory: string | null | undefined
): Promise<boolean> {
  const dbPath = stateDirectory ? journalDomainDatabasePath(stateDirectory) : ''
  if (!dbPath) {
    return false
  }
  try {
    if (!(await stat(dbPath)).isFile()) {
      throw new Error('journal_database_not_file')
    }
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return false
    }
    throw error
  }
}

export async function readJournalDatabaseViaWorker(
  stateDirectory: string | null | undefined,
  operation: JournalSqlDatabaseRead
): Promise<JournalSqlDatabaseReadResult | null> {
  const host = getStructuredAgentSessionHost()
  const hostJdb = host?.deps?.journalDatabase
  const resolvedDir =
    stateDirectory !== undefined ? stateDirectory : hostJournalStateDirectory(host)
  if (
    hostJdb &&
    typeof hostJdb === 'object' &&
    'readers' in hostJdb &&
    hostJdb.readers &&
    typeof hostJdb.readers.database === 'function' &&
    !('isClosed' in hostJdb && hostJdb.isClosed === true) &&
    resolvedDir &&
    typeof hostJdb.stateDirectory === 'string' &&
    resolve(resolvedDir) === resolve(hostJdb.stateDirectory)
  ) {
    return hostJdb.readers.database(operation)
  }
  if (!resolvedDir || !(await hasJournalDomainDatabaseFile(resolvedDir))) {
    return null
  }
  const pool = new JournalSqlReaderPool(
    journalDomainDatabasePath(resolvedDir),
    journalDatabasePath(resolvedDir),
    standaloneReaderWorkerPathOverride
  )
  try {
    return await pool.database(operation)
  } finally {
    await pool.close()
  }
}
