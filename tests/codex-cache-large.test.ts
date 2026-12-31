import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises'
import { join, resolve } from 'path'
import type { ParsedProviderCall } from '../src/providers/types.js'

// Integration-group stress regression: the historical failure only reproduced with a
// cache payload above 60 MB, so this deliberately allocates one. Fault-injection
// coverage for the same writer lives in codex-cache-write.test.ts.
let dir: string
let session: string
let finalPath: string
let mod: typeof import('../src/codex-cache.js')
let warning: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  vi.resetModules()
  await mkdir(resolve('.cache'), { recursive: true })
  dir = await mkdtemp(resolve('.cache/codex-large-'))
  vi.stubEnv('CODEBURN_CACHE_DIR', dir)
  warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  session = join(dir, 'session.jsonl')
  finalPath = join(dir, 'codex-results.json')
  await writeFile(session, '{}\n')
  mod = await import('../src/codex-cache.js')
  const fp = (await mod.fingerprintFile(session))!
  await mod.writeCachedCodexResults(session, 'project', [{ costUSD: 1 }] as ParsedProviderCall[], fp)
  await mod.flushCodexCache()
  await mod.writeCachedCodexResults(session, 'project', [{ costUSD: 2 }] as ParsedProviderCall[], fp)
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

it('writes a cache larger than 60 MB completely', async () => {
  await mod.writeCachedCodexResults(session, 'project', [
    { costUSD: 3, userMessage: 'x'.repeat(60_543_405) } as ParsedProviderCall,
  ], (await mod.fingerprintFile(session))!)
  await mod.flushCodexCache()
  const raw = await readFile(finalPath, 'utf8')
  expect(raw.length).toBeGreaterThan(60_543_405)
  expect(JSON.parse(raw).files[session].calls[0].userMessage.length).toBe(60_543_405)
  expect((await readdir(dir)).filter(name => name.endsWith('.tmp'))).toEqual([])
  expect(warning).not.toHaveBeenCalled()
})
