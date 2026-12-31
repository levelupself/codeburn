import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { access, mkdir, stat, utimes } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { createCursorProvider } from '../src/providers/cursor.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import type { ParsedProviderCall } from '../src/providers/types.js'
import { createTestHome } from './helpers/test-home.js'

// Runs after each adapter query, so a test can change the database while a parse is under way.
const hooks = vi.hoisted(() => ({ afterQuery: null as ((sql: string) => void) | null }))
vi.mock('../src/sqlite.js', async (importOriginal) => {
  const sqlite = await importOriginal<typeof import('../src/sqlite.js')>()
  return {
    ...sqlite,
    openDatabase(path: string) {
      const db = sqlite.openDatabase(path)
      return {
        query<T extends Record<string, unknown>>(sql: string, params?: unknown[]): T[] {
          const rows = db.query<T>(sql, params)
          hooks.afterQuery?.(sql)
          return rows
        },
        close: () => db.close(),
      }
    },
  }
})

let root: string
const writers: DatabaseSync[] = []

beforeEach(async () => {
  hooks.afterQuery = null
  root = await createTestHome('cursor-source-')
  vi.stubEnv('CODEBURN_CACHE_DIR', join(root, 'cache'))
})

afterEach(() => {
  for (const writer of writers.splice(0)) writer.close()
  vi.unstubAllEnvs()
  clearSessionCache()
})

async function openWriter(path: string, { wal }: { wal: boolean }): Promise<DatabaseSync> {
  await mkdir(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  writers.push(db)
  if (wal) {
    // Keep committed rows in the -wal file: no automatic checkpoint, and the open
    // connection prevents the checkpoint SQLite runs when the last connection closes.
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA wal_autocheckpoint = 0')
  }
  db.exec('CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
  return db
}

function addBubble(db: DatabaseSync, conversationId: string, createdAt = new Date()): void {
  db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(`bubbleId:${conversationId}:1`, JSON.stringify({
    tokenCount: { inputTokens: 1000, outputTokens: 100 }, modelInfo: { modelName: 'claude-4.6-sonnet' },
    createdAt: createdAt.toISOString(), conversationId, text: 'synthetic reply', type: 2,
  }))
}

async function parse(dbPath: string): Promise<ParsedProviderCall[]> {
  const parser = createCursorProvider(dbPath).createSessionParser({ path: dbPath, project: 'cursor', provider: 'cursor' }, new Set())
  const calls: ParsedProviderCall[] = []
  for await (const call of parser.parse()) calls.push(call)
  return calls
}

const sessions = (calls: ParsedProviderCall[]) => calls.map(call => call.sessionId).sort()

async function mainStamp(path: string) {
  const s = await stat(path)
  return { size: s.size, mtimeMs: s.mtimeMs }
}

// Mirrors the provider's per-platform default, which derives from the synthetic home.
function defaultCursorDbPath(): string {
  const storage = ['User', 'globalStorage', 'state.vscdb']
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Cursor', ...storage)
  if (process.platform === 'win32') return join(homedir(), 'AppData', 'Roaming', 'Cursor', ...storage)
  return join(homedir(), '.config', 'Cursor', ...storage)
}

describe('Cursor cache source identity', () => {
  it('serves rows committed only to the WAL on the next parse', async () => {
    const dbPath = join(root, 'wal', 'state.vscdb')
    const writer = await openWriter(dbPath, { wal: true })
    addBubble(writer, 'conv-1')
    const before = await mainStamp(dbPath)
    expect(sessions(await parse(dbPath))).toEqual(['conv-1'])

    addBubble(writer, 'conv-2')
    expect(await mainStamp(dbPath)).toEqual(before) // Precondition: only the WAL changed.
    expect(sessions(await parse(dbPath))).toEqual(['conv-1', 'conv-2'])
  })

  it('never shares results between databases with equal main-file size and mtime', async () => {
    const first = join(root, 'a', 'state.vscdb')
    const second = join(root, 'b', 'state.vscdb')
    const createdAt = new Date()
    for (const [path, conversation] of [[first, 'conv-a'], [second, 'conv-b']] as const) {
      const writer = await openWriter(path, { wal: false })
      addBubble(writer, conversation, createdAt)
    }
    const stamp = new Date('2026-12-02T00:00:00.000Z')
    await utimes(first, stamp, stamp)
    await utimes(second, stamp, stamp)
    expect(await mainStamp(second)).toEqual(await mainStamp(first)) // Precondition.

    expect(sessions(await parse(first))).toEqual(['conv-a'])
    expect(sessions(await parse(second))).toEqual(['conv-b'])
    expect(sessions(await parse(first))).toEqual(['conv-a'])
  })

  it('does not publish results when the database changes while it is parsed', async () => {
    const dbPath = join(root, 'changing', 'state.vscdb')
    const writer = await openWriter(dbPath, { wal: false })
    addBubble(writer, 'conv-1')
    hooks.afterQuery = sql => {
      // The bubble rows are already read, so this commit is missing from the first parse.
      if (!sql.includes('$.tokenCount.inputTokens')) return
      hooks.afterQuery = null
      addBubble(writer, 'conv-2')
    }
    expect(sessions(await parse(dbPath))).toEqual(['conv-1'])
    expect(sessions(await parse(dbPath))).toEqual(['conv-1', 'conv-2'])
  })

  it('writes its cache under CODEBURN_CACHE_DIR', async () => {
    const dbPath = join(root, 'override', 'state.vscdb')
    addBubble(await openWriter(dbPath, { wal: false }), 'conv-1')
    await parse(dbPath)
    await access(join(root, 'cache', 'cursor-results.json'))
    await expect(access(join(homedir(), '.cache', 'codeburn', 'cursor-results.json'))).rejects.toThrow()
  })

  it('does not skip a database whose main file predates the range but whose WAL does not', async () => {
    const dbPath = defaultCursorDbPath()
    const writer = await openWriter(dbPath, { wal: true })
    const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
    addBubble(writer, 'conv-old', old)
    await utimes(dbPath, old, old)
    addBubble(writer, 'conv-today')
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    expect((await stat(dbPath)).mtimeMs).toBeLessThan(start.getTime()) // Precondition.

    const projects = await parseAllSessions({ start, end: new Date(Date.now() + 60_000) }, 'cursor')
    expect(projects.flatMap(p => p.sessions.map(s => s.sessionId))).toEqual(['conv-today'])
  })
})
