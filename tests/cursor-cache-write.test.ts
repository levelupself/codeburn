import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, readFile, readdir, utimes, writeFile } from 'fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'path'

import type { ParsedProviderCall } from '../src/providers/types.js'
import { createTestHome } from './helpers/test-home.js'

const faults = vi.hoisted(() => ({ stage: '', bytes: 0 }))
vi.mock('fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('fs/promises')>()
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args)
      return {
        writeFile: async (payload: string, options: { encoding: BufferEncoding }) => {
          if (faults.stage === 'write') {
            await handle.writeFile(payload.slice(0, faults.bytes), options)
            throw new Error('injected write EIO')
          }
          await handle.writeFile(payload, options)
        },
        sync: async () => {
          if (faults.stage === 'sync') throw new Error('injected sync EIO')
          await handle.sync()
        },
        close: async () => {
          await handle.close()
          if (faults.stage === 'close') throw new Error('injected close EIO')
        },
      }
    },
    rename: async (...args: Parameters<typeof fs.rename>) => {
      if (faults.stage === 'rename') throw new Error('injected rename EACCES')
      return fs.rename(...args)
    },
  }
})

let cacheDir: string
let finalPath: string
let dbPath: string
let db: DatabaseSync
let previous: string
let warning: ReturnType<typeof vi.spyOn>

function addBubble(conversationId: string): void {
  db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(`bubbleId:${conversationId}:1`, JSON.stringify({
    tokenCount: { inputTokens: 1000, outputTokens: 100 }, modelInfo: { modelName: 'claude-4.6-sonnet' },
    createdAt: new Date().toISOString(), conversationId, text: 'synthetic reply', type: 2,
  }))
}

async function parse(): Promise<string[]> {
  const { createCursorProvider } = await import('../src/providers/cursor.js')
  const parser = createCursorProvider(dbPath).createSessionParser({ path: dbPath, project: 'cursor', provider: 'cursor' }, new Set())
  const calls: ParsedProviderCall[] = []
  for await (const call of parser.parse()) calls.push(call)
  return calls.map(call => call.sessionId).sort()
}

const temps = async () => (await readdir(cacheDir)).filter(name => name.endsWith('.tmp'))
const warnings = () => warning.mock.calls.flat().join(' ')

beforeEach(async () => {
  vi.resetModules()
  faults.stage = ''
  faults.bytes = 0
  const root = await createTestHome('cursor-write-')
  cacheDir = join(root, 'cache')
  vi.stubEnv('CODEBURN_CACHE_DIR', cacheDir)
  warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  finalPath = join(cacheDir, 'cursor-results.json')
  await mkdir(join(root, 'cursor'), { recursive: true })
  dbPath = join(root, 'cursor', 'state.vscdb')
  db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
  addBubble('conv-1')
  expect(await parse()).toEqual(['conv-1'])
  previous = await readFile(finalPath, 'utf8')
  addBubble('conv-2')
  // A distinct mtime, so the change is visible even on coarse-timestamp filesystems.
  const changed = new Date(Date.now() - 60 * 60 * 1000)
  await utimes(dbPath, changed, changed)
})

afterEach(() => {
  db.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('Cursor cache write failures', () => {
  it.each([
    ['write', 0],
    ['write', 64],
    ['sync', 0],
    ['close', 0],
    ['rename', 0],
  ])('reports %s failure after %i bytes and preserves the complete cache', async (stage, bytes) => {
    faults.stage = stage
    faults.bytes = bytes
    expect(await parse()).toEqual(['conv-1', 'conv-2'])
    expect(warnings()).toContain(`injected ${stage}`)
    expect(warnings()).toContain('stale')
    expect(await readFile(finalPath, 'utf8')).toBe(previous)
    expect(await temps()).toEqual([])

    faults.stage = ''
    expect(await parse()).toEqual(['conv-1', 'conv-2'])
    const cache = JSON.parse(await readFile(finalPath, 'utf8'))
    expect(cache.calls.map((call: ParsedProviderCall) => call.sessionId).sort()).toEqual(['conv-1', 'conv-2'])
    expect(await temps()).toEqual([])
  })

  it('reclaims a dead writer temporary file but leaves a live writer alone', async () => {
    const dead = join(cacheDir, 'cursor-results.json.2222222222222222.2147483647.tmp')
    const live = join(cacheDir, `cursor-results.json.3333333333333333.${process.pid}.tmp`)
    const unrelated = join(cacheDir, 'other.tmp')
    await writeFile(dead, 'partial')
    await writeFile(live, 'active')
    await writeFile(unrelated, 'keep')
    expect(await parse()).toEqual(['conv-1', 'conv-2'])
    expect(await readdir(cacheDir)).not.toContain(dead.split('/').at(-1))
    expect(await readFile(live, 'utf8')).toBe('active')
    expect(await readFile(unrelated, 'utf8')).toBe('keep')
    expect(warnings()).toContain('unfinished')
  })
})
