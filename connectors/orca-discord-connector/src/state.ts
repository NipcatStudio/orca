import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { ref } from './config.ts'
import { hash } from './media.ts'
import { record } from './messages.ts'
export type Topic = {
  uid: string
  thread: string
  forumId?: string
  root: string
  digest: string
  cursor: number
  closed: number
}
export type Route = { channel: string; external: string; thread: number; message: string }
export type ProgressRow = ReturnType<typeof readProgress>
export type Archive = Record<string, unknown> & { id: string; groupId: string }
export type Choice = {
  channel: string
  external: string
  promptId?: string
  optionId?: string
  uid?: string
  question?: string
  label: string
  groupId: string
  message: string
  prompt?: string
}
function field(value: unknown) {
  if (typeof value !== 'string') {
    throw new Error('Invalid stored text')
  }
  return value
}
function integer(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error('Invalid stored integer')
  }
  return value
}
function readTopic(row: Record<string, unknown>): Topic {
  return {
    uid: field(row.uid),
    thread: field(row.thread),
    forumId: row.forum_id === null ? undefined : field(row.forum_id),
    root: field(row.root),
    digest: field(row.digest),
    cursor: integer(row.cursor),
    closed: integer(row.closed)
  }
}
function readMessage(row: Record<string, unknown>) {
  return { message: field(row.message), channel: field(row.channel) }
}
function readRoute(row: Record<string, unknown>): Route {
  return { ...readMessage(row), external: field(row.external), thread: integer(row.thread) }
}
function readArchive(row: Record<string, unknown>): Archive {
  const raw = row.payload
  if (typeof raw !== 'string') {
    throw new Error('Invalid stored text')
  }
  return { ...record(JSON.parse(raw)), id: field(row.id), groupId: field(row.group_id) }
}
function readProgress(row: Record<string, unknown>) {
  return {
    ...readMessage(row),
    external: field(row.external),
    turn: integer(row.turn),
    at: integer(row.at)
  }
}
// Keep the original per-Bot directory so existing topics, cards and cursors survive upgrades.
export function partitionKey(botId: string, guildId: string, forumId: string) {
  return hash(JSON.stringify([botId, guildId, forumId]))
}
export class State {
  db: DatabaseSync
  readonly botId?: string
  constructor(dir: string, botId?: string) {
    this.botId = botId
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(dir, 'state.db'))
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
 CREATE TABLE IF NOT EXISTS item_topics(uid TEXT PRIMARY KEY,thread TEXT UNIQUE,root TEXT,digest TEXT,cursor INTEGER,closed INTEGER);
 CREATE TABLE IF NOT EXISTS receipts(message TEXT PRIMARY KEY,channel TEXT,external TEXT,at INTEGER);
 CREATE TABLE IF NOT EXISTS delivery_receipts(id TEXT PRIMARY KEY,at INTEGER);
 CREATE TABLE IF NOT EXISTS sent_messages(id TEXT PRIMARY KEY,message TEXT,channel TEXT,at INTEGER);
 CREATE TABLE IF NOT EXISTS backfill_cursors(channel TEXT PRIMARY KEY,message TEXT);
 CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT);
 CREATE TABLE IF NOT EXISTS routes(message TEXT PRIMARY KEY,channel TEXT,external TEXT,thread INTEGER);
 CREATE INDEX IF NOT EXISTS by_external ON routes(external);
 CREATE TABLE IF NOT EXISTS buttons(id TEXT PRIMARY KEY,group_id TEXT,payload TEXT);
 CREATE TABLE IF NOT EXISTS decisions(group_id TEXT PRIMARY KEY,choice TEXT,at INTEGER);
 CREATE TABLE IF NOT EXISTS progress(external TEXT PRIMARY KEY,turn INTEGER,channel TEXT,message TEXT,at INTEGER);
 CREATE TABLE IF NOT EXISTS card_archives(id TEXT PRIMARY KEY,group_id TEXT,payload TEXT);
 CREATE INDEX IF NOT EXISTS by_archive_group ON card_archives(group_id);`)
    if (
      !this.db.prepare("SELECT 1 FROM pragma_table_info('item_topics') WHERE name='forum_id'").get()
    ) {
      this.db.exec('ALTER TABLE item_topics ADD COLUMN forum_id TEXT')
    }
    const cutoff = Date.now() - 30 * 86400000
    this.db.prepare('DELETE FROM delivery_receipts WHERE at<?').run(cutoff)
  }
  close() {
    this.db.close()
  }
  get(key: string) {
    const value = this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value
    return typeof value === 'string' ? value : undefined
  }
  set(key: string, value: string) {
    this.db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run(key, value)
  }
  topic(uid: string) {
    const row = this.db.prepare('SELECT * FROM item_topics WHERE uid=?').get(uid)
    return row && readTopic(row)
  }
  bound(thread: string) {
    const row = this.db.prepare('SELECT * FROM item_topics WHERE thread=?').get(thread)
    return row && readTopic(row)
  }
  topics() {
    return this.db.prepare('SELECT * FROM item_topics').all().map(readTopic)
  }
  save(t: Topic) {
    this.db
      .prepare(
        `INSERT INTO item_topics(uid,thread,root,digest,cursor,closed,forum_id) VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(uid) DO UPDATE SET root=excluded.root,digest=excluded.digest,cursor=excluded.cursor,closed=excluded.closed,forum_id=excluded.forum_id`
      )
      .run(t.uid, t.thread, t.root, t.digest, t.cursor, t.closed, t.forumId ?? null)
  }
  deleting(thread: string) {
    return this.get(`deleting:${thread}`) === '1'
  }
  deleteTopic({ uid, thread }: Topic) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const removed = this.db
        .prepare('DELETE FROM item_topics WHERE uid=? AND thread=?')
        .run(uid, thread)
      if (removed.changes) {
        this.db.prepare('DELETE FROM backfill_cursors WHERE channel=?').run(thread)
        this.db.prepare('DELETE FROM routes WHERE channel=?').run(thread)
        this.db.prepare('DELETE FROM receipts WHERE channel=?').run(thread)
        this.db.prepare('DELETE FROM progress WHERE channel=?').run(thread)
        this.db
          .prepare("DELETE FROM sent_messages WHERE channel=? AND id LIKE 'event:%'")
          .run(thread)
        this.db
          .prepare('DELETE FROM meta WHERE key IN (?,?,?)')
          .run(`question:${uid}`, `mute:${thread}`, `deleting:${thread}`)
      }
      this.db.exec('COMMIT')
      return !!removed.changes
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  bind(r: Route) {
    this.db
      .prepare('INSERT OR REPLACE INTO routes VALUES(?,?,?,?)')
      .run(r.message, r.channel, r.external, r.thread)
  }
  route(external: string) {
    const row = this.db
      .prepare('SELECT * FROM routes WHERE external=? ORDER BY rowid DESC LIMIT 1')
      .get(external)
    return row && readRoute(row)
  }
  threadRoute(channel: string) {
    // Legacy watched-thread notifications never enrolled the owner in a conversation.
    const sql = `SELECT * FROM routes WHERE channel=? AND thread=1
        AND NOT EXISTS (SELECT 1 FROM meta WHERE key='extnotice:'||routes.external AND value='1')
        ORDER BY rowid DESC LIMIT 1`
    const row = this.db.prepare(sql).get(channel)
    return row && readRoute(row)
  }
  lookup(value: string) {
    if (!value.startsWith('discord:msg:')) {
      return undefined
    }
    const row = this.db.prepare('SELECT * FROM routes WHERE message=?').get(value.slice(12))
    return row && readRoute(row)
  }
  waking(external: string) {
    const message = this.get(`wake:${external}`)
    return message ? ref(message) : null
  }
  received(id: string) {
    return !!this.db.prepare('SELECT id FROM delivery_receipts WHERE id=?').get(id)
  }
  accept(channel: string, message: string) {
    this.db.prepare('INSERT OR IGNORE INTO delivery_receipts VALUES(?,?)').run(message, Date.now())
    this.advance(channel, message)
  }
  advance(channel: string, message: string) {
    const sql = `INSERT INTO backfill_cursors VALUES(?,?) ON CONFLICT(channel) DO UPDATE SET message=excluded.message
      WHERE length(message)<length(excluded.message) OR (length(message)=length(excluded.message) AND message<excluded.message)`
    this.db.prepare(sql).run(channel, message)
  }
  cursors() {
    return this.db.prepare('SELECT * FROM backfill_cursors').all().map(readMessage)
  }
  dropCursor(channel: string, message: string) {
    const sql = 'DELETE FROM backfill_cursors WHERE channel=? AND message=?'
    this.db.prepare(sql).run(channel, message)
  }
  sent(id: string) {
    const value = this.db.prepare('SELECT message FROM sent_messages WHERE id=?').get(id)?.message
    return typeof value === 'string' ? value : undefined
  }
  remember(id: string, message: string, channel: string) {
    this.db
      .prepare('INSERT OR IGNORE INTO sent_messages VALUES(?,?,?,?)')
      .run(id, message, channel, Date.now())
  }
  watch(r: Route) {
    this.db
      .prepare('INSERT OR REPLACE INTO receipts VALUES(?,?,?,?)')
      .run(r.message, r.channel, r.external, Date.now())
  }
  receipts() {
    return this.db
      .prepare('SELECT * FROM receipts')
      .all()
      .map((row) => ({ ...readMessage(row), external: field(row.external), at: integer(row.at) }))
  }
  clear(message: string) {
    this.db.prepare('DELETE FROM receipts WHERE message=?').run(message)
  }
  button(id: string, choice: Choice) {
    this.db
      .prepare('INSERT OR REPLACE INTO buttons VALUES(?,?,?)')
      .run(id, choice.groupId, JSON.stringify(choice))
  }
  choice(id: string) {
    const raw = this.db.prepare('SELECT payload FROM buttons WHERE id=?').get(id)?.payload
    if (typeof raw !== 'string') {
      return null
    }
    const row = record(JSON.parse(raw))
    return {
      ...readMessage(row),
      groupId: field(row.groupId),
      external: field(row.external),
      label: field(row.label),
      ...(typeof row.uid === 'string'
        ? { uid: row.uid, question: field(row.question) }
        : { promptId: field(row.promptId) }),
      ...(typeof row.optionId === 'string' ? { optionId: row.optionId } : {}),
      ...(typeof row.prompt === 'string' ? { prompt: row.prompt } : {})
    } satisfies Choice
  }
  saveArchive(id: string, groupId: string, payload: Record<string, unknown>) {
    this.db
      .prepare('INSERT OR REPLACE INTO card_archives VALUES(?,?,?)')
      .run(id, groupId, JSON.stringify(payload))
  }
  getArchive(id: string) {
    const row = this.db.prepare('SELECT * FROM card_archives WHERE id=?').get(id)
    return row ? readArchive(row) : null
  }
  getArchiveByGroup(groupId: string) {
    const row = this.db
      .prepare('SELECT * FROM card_archives WHERE group_id=? ORDER BY rowid DESC LIMIT 1')
      .get(groupId)
    return row ? readArchive(row) : null
  }
  decided(groupId: string) {
    return !!this.db.prepare('SELECT 1 FROM decisions WHERE group_id=?').get(groupId)
  }
  claim(groupId: string, id: string) {
    return (
      this.db.prepare('INSERT OR IGNORE INTO decisions VALUES(?,?,?)').run(groupId, id, Date.now())
        .changes === 1
    )
  }
  release(groupId: string) {
    this.db.prepare('DELETE FROM decisions WHERE group_id=?').run(groupId)
  }
  getProgress(external: string) {
    const row = this.db.prepare('SELECT * FROM progress WHERE external=?').get(external)
    return row && readProgress(row)
  }
  setProgress(row: ProgressRow) {
    this.db
      .prepare('INSERT OR REPLACE INTO progress VALUES(?,?,?,?,?)')
      .run(row.external, row.turn, row.channel, row.message, row.at)
  }
  deleteProgress(external: string) {
    this.db.prepare('DELETE FROM progress WHERE external=?').run(external)
  }
  listProgress() {
    return this.db.prepare('SELECT * FROM progress').all().map(readProgress)
  }
}
