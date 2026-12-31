import { readFile, readdir, mkdir, open, realpath, rename, stat, unlink } from 'fs/promises'
import { randomBytes } from 'crypto'
import { join } from 'path'
import { homedir } from 'os'

import type { ParsedProviderCall } from './providers/types.js'

// Bump when parsed token or metadata semantics change. Stored costUSD is only a
// snapshot: the Cursor provider reprices cached calls using the current rates/aliases.
// v3 identifies the source by canonical path and WAL state and stores each call's
// pricing model; v2 entries matched on main-file size/mtime alone and are discarded.
export const CURSOR_CACHE_VERSION = 3
const CACHE_FILE = 'cursor-results.json'

/// A parsed call plus the model it is priced with. Rows without a model are displayed as
/// `cursor-auto` but priced as a fixed model, so the display label cannot be repriced.
export type CachedCursorCall = ParsedProviderCall & { pricingModel: string }

type FileStamp = { mtimeMs: number; sizeBytes: number }

/// Identity and freshness of one SQLite database. In WAL mode a commit can change only
/// the `-wal` sibling, so the main file's size and mtime cannot show that rows changed.
export type CursorSourceFingerprint = {
  path: string
  db: FileStamp
  wal: FileStamp | null
}

type ResultCache = {
  version: number
  source: CursorSourceFingerprint
  calls: CachedCursorCall[]
}

function getCacheDir(): string {
  return process.env['CODEBURN_CACHE_DIR'] ?? join(homedir(), '.cache', 'codeburn')
}

function getCachePath(): string {
  return join(getCacheDir(), CACHE_FILE)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isLiveProcess(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

// Every Cursor temporary file names its writer, so only dead writers' files are removed.
async function cleanOrphanedTemps(): Promise<void> {
  const dir = getCacheDir()
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[codeburn] Could not inspect unfinished Cursor cache writes in ${dir}: ${errorMessage(error)}`)
    }
    return
  }
  for (const name of names) {
    const match = /^cursor-results\.json\.[a-f0-9]{16}\.(\d+)\.tmp$/.exec(name)
    if (!match || isLiveProcess(Number(match[1]))) continue
    const path = join(dir, name)
    try {
      const info = await stat(path)
      if (!info.isFile()) continue
      console.warn(`[codeburn] Removing unfinished Cursor cache write from a stopped process: ${path} (${info.size} bytes).`)
      await unlink(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[codeburn] Could not clean Cursor cache temporary file ${path}: ${errorMessage(error)}`)
      }
    }
  }
}

async function stampFile(path: string): Promise<FileStamp | null> {
  try {
    const s = await stat(path)
    return { mtimeMs: s.mtimeMs, sizeBytes: s.size }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/// Null when the source cannot be identified; callers then neither read nor write the cache.
export async function fingerprintCursorSource(dbPath: string): Promise<CursorSourceFingerprint | null> {
  try {
    // SQLite resolves symlinks and keeps the -wal file beside the real database.
    const path = await realpath(dbPath)
    const db = await stampFile(path)
    if (!db) return null
    return { path, db, wal: await stampFile(`${path}-wal`) }
  } catch {
    return null
  }
}

function sameStamp(a: FileStamp | null | undefined, b: FileStamp | null): boolean {
  if (!a || !b) return !a && !b
  return a.mtimeMs === b.mtimeMs && a.sizeBytes === b.sizeBytes
}

function sameSource(stored: Partial<CursorSourceFingerprint> | undefined, current: CursorSourceFingerprint): boolean {
  return stored?.path === current.path && !!stored.db && sameStamp(stored.db, current.db) && sameStamp(stored.wal, current.wal)
}

export async function readCachedResults(dbPath: string): Promise<CachedCursorCall[] | null> {
  await cleanOrphanedTemps()
  try {
    const fingerprint = await fingerprintCursorSource(dbPath)
    if (!fingerprint) return null

    const raw = await readFile(getCachePath(), 'utf-8')
    const cache = JSON.parse(raw) as Partial<ResultCache> | null
    if (cache?.version !== CURSOR_CACHE_VERSION || !sameSource(cache.source, fingerprint)) return null
    if (!Array.isArray(cache.calls) || !cache.calls.every(call => typeof call?.pricingModel === 'string')) return null
    return cache.calls
  } catch {
    return null
  }
}

/// Publishes calls parsed from `parsedFrom` only when the source is unchanged since then,
/// so rows committed during the parse are never hidden behind the newer fingerprint.
export async function writeCachedResults(parsedFrom: CursorSourceFingerprint, calls: CachedCursorCall[]): Promise<void> {
  const current = await fingerprintCursorSource(parsedFrom.path)
  if (!current || !sameSource(parsedFrom, current)) return

  let tempPath: string | undefined
  let ownsTemp = false
  try {
    await cleanOrphanedTemps()
    await mkdir(getCacheDir(), { recursive: true })
    const finalPath = getCachePath()
    tempPath = `${finalPath}.${randomBytes(8).toString('hex')}.${process.pid}.tmp`
    const cache: ResultCache = { version: CURSOR_CACHE_VERSION, source: parsedFrom, calls }
    const handle = await open(tempPath, 'wx', 0o600)
    ownsTemp = true
    try {
      await handle.writeFile(JSON.stringify(cache), { encoding: 'utf-8' })
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tempPath, finalPath)
  } catch (error) {
    // Cache persistence is optional, but failure is not silent. The parsed results are
    // still returned; the last complete disk snapshot must remain intact.
    console.warn(`[codeburn] Failed to update Cursor cache ${getCachePath()}; the disk cache may be stale: ${errorMessage(error)}`)
  } finally {
    if (ownsTemp && tempPath) {
      try { await unlink(tempPath) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.warn(`[codeburn] Could not remove Cursor cache temporary file ${tempPath}: ${errorMessage(error)}`)
        }
      }
    }
  }
}
