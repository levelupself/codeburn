import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'

import { createTestHome, runCli } from './helpers/test-home.js'

const unknown = 'fixture-unknown-cursor-model'
let home: string
let cache: string
let dbPath: string
let original: Buffer
let originalMtime: number
let date: string

// Mirrors the provider's per-platform default, which derives from the synthetic home.
function cursorDbPath(root: string): string {
  const storage = ['User', 'globalStorage', 'state.vscdb']
  if (process.platform === 'darwin') return join(root, 'Library', 'Application Support', 'Cursor', ...storage)
  if (process.platform === 'win32') return join(root, 'AppData', 'Roaming', 'Cursor', ...storage)
  return join(root, '.config', 'Cursor', ...storage)
}

// A null cache directory uses the default location under the synthetic home.
function cli(args: string[], cacheDir: string | null = cache) {
  const result = runCli(home, args, cacheDir ? { cacheDir } : {})
  expect(result.status, result.stderr).toBe(0)
  return result
}

type Report = { cost: number; stderr: string }

// Report costs are rounded to cents, so fixture token counts keep every expected total exact.
function report(cacheDir: string | null = cache): Report {
  const result = cli(['report', '--provider', 'cursor', '--format', 'json', '-p', 'all'], cacheDir)
  return { cost: JSON.parse(result.stdout).overview.cost as number, stderr: result.stderr }
}

async function coldReport(): Promise<Report> {
  await rm(join(cache, 'cursor-results.json'), { force: true })
  return report()
}

function dayCost(): number | undefined {
  const result = cli(['status', '--format', 'menubar-json', '--period', 'all', '--no-optimize'])
  return JSON.parse(result.stdout).history.daily.find((d: { date: string }) => d.date === date)?.cost
}

// The price table is persisted outside CODEBURN_CACHE_DIR; a fresh cached table replaces the snapshot.
async function setPrices(prices: Record<string, { input: number; output: number }>) {
  const pricingDir = join(home, '.cache/codeburn')
  await mkdir(pricingDir, { recursive: true })
  await writeFile(join(pricingDir, 'litellm-pricing.json'), JSON.stringify({
    timestamp: Date.now(),
    data: Object.fromEntries(Object.entries(prices).map(([model, { input, output }]) => [model, {
      inputCostPerToken: input, outputCostPerToken: output, cacheWriteCostPerToken: input * 1.25,
      cacheReadCostPerToken: input * 0.1, webSearchCostPerRequest: 0, fastMultiplier: 1,
    }])),
  }))
}

beforeEach(async () => {
  home = await createTestHome('cursor-repricing-')
  cache = join(home, 'cache')
  const day = new Date()
  day.setUTCDate(day.getUTCDate() - 10) // Yesterday refresh cannot mask stale historical costs.
  day.setUTCHours(12, 0, 0, 0)
  date = day.toISOString().slice(0, 10)
  dbPath = cursorDbPath(home)
  await mkdir(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
  const insert = db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
  const bubble = (conversationId: string, inputTokens: number, outputTokens: number, modelInfo?: { modelName: string }) =>
    insert.run(`bubbleId:${conversationId}:1`, JSON.stringify({
      tokenCount: { inputTokens, outputTokens }, ...(modelInfo ? { modelInfo } : {}),
      createdAt: day.toISOString(), conversationId, text: 'synthetic reply', type: 2,
    }))
  bubble('conv-unknown', 1_000_000, 10_000, { modelName: unknown })
  bubble('conv-null', 100_000, 2_000) // No model: displayed as cursor-auto, priced as claude-sonnet-4-5.
  bubble('conv-default', 200_000, 4_000, { modelName: 'default' })
  db.close()
  await utimes(dbPath, day, day)
  original = await readFile(dbPath)
  originalMtime = (await stat(dbPath)).mtimeMs
})

afterEach(async () => {
  expect((await readFile(dbPath)).equals(original)).toBe(true)
  expect((await stat(dbPath)).mtimeMs).toBe(originalMtime)
  await rm(home, { recursive: true, force: true })
})

// Snapshot rates per token: claude-sonnet-4-5 3e-6 in / 15e-6 out, claude-opus-4-5 5e-6 / 25e-6.
// The null and default rows cost 0.99 at Sonnet rates (1.65 if wrongly priced as Opus); the
// unknown row costs 3.15 when aliased to Sonnet and 5.25 when aliased to Opus.
const autoCost = 0.99

describe('Cursor CLI repricing across separate processes', () => {
  it('names unknown pricing models on both cold and warm reports', async () => {
    const cold = report()
    const written = await stat(join(cache, 'cursor-results.json'))
    const warm = report()
    const reused = await stat(join(cache, 'cursor-results.json'))
    expect([reused.ino, reused.mtimeMs]).toEqual([written.ino, written.mtimeMs]) // The warm run was a cache hit.
    for (const [label, result] of [['cold', cold], ['warm', warm]] as const) {
      expect(result.cost, label).toBeCloseTo(autoCost, 8)
      expect(result.stderr, label).toContain('no known price')
      expect(result.stderr, label).toContain(unknown)
    }
  })

  it('applies saved, changed and removed aliases to warm calls with an unchanged database', async () => {
    report() // cold
    report() // warm
    for (const [target, expected] of [['claude-sonnet-4-5', 3.15], ['claude-opus-4-5', 5.25]] as const) {
      cli(['model-alias', unknown, target])
      const warm = report()
      const cold = await coldReport()
      expect(warm.cost).toBeCloseTo(expected + autoCost, 8)
      expect(warm.cost).toBe(cold.cost)
      expect(warm.stderr).not.toContain('no known price')
    }
    cli(['model-alias', '--remove', unknown])
    const removed = report()
    expect(removed.cost).toBeCloseTo(autoCost, 8)
    expect(removed.stderr).toContain(unknown)
    expect(removed.cost).toBe((await coldReport()).cost)
  }, 60_000)

  it('prices null and default models with their hidden model, not the cursor-auto display label', async () => {
    report() // cold
    cli(['model-alias', 'cursor-auto', 'claude-opus-4-5'])
    const aliased = report()
    expect(aliased.cost).toBeCloseTo(autoCost, 8)
    expect(aliased.cost).toBe((await coldReport()).cost)

    await setPrices({ 'claude-sonnet-4-5': { input: 1e-5, output: 2e-5 } })
    const repriced = report()
    expect(repriced.cost).toBeCloseTo(300_000 * 1e-5 + 6_000 * 2e-5, 8)
    expect(repriced.cost).toBe((await coldReport()).cost)
  }, 60_000)

  it('refreshes historical daily totals after alias and effective price changes', async () => {
    expect(dayCost()).toBeCloseTo(autoCost, 8)
    cli(['model-alias', unknown, 'claude-sonnet-4-5'])
    expect(dayCost()).toBeCloseTo(3.15 + autoCost, 8)
    cli(['model-alias', unknown, 'claude-opus-4-5'])
    expect(dayCost()).toBeCloseTo(5.25 + autoCost, 8)
    cli(['model-alias', unknown, 'claude-sonnet-4-5'])

    // The effective price table changes while aliases and the database stay fixed.
    await setPrices({ 'claude-sonnet-4-5': { input: 1e-5, output: 2e-5 } })
    expect(dayCost()).toBeCloseTo(1_300_000 * 1e-5 + 16_000 * 2e-5, 8)
    await setPrices({ 'claude-sonnet-4-5': { input: 2e-5, output: 2e-5 } })
    expect(dayCost()).toBeCloseTo(1_300_000 * 2e-5 + 16_000 * 2e-5, 8)
  }, 60_000)

  it('discards a legacy cache whose calls lack pricing models', async () => {
    // Version 2 matched on main-file size and mtime alone and stored only display models.
    const legacyDir = join(home, '.cache/codeburn')
    await mkdir(legacyDir, { recursive: true })
    const legacyPath = join(legacyDir, 'cursor-results.json')
    await writeFile(legacyPath, JSON.stringify({
      version: 2, dbMtimeMs: originalMtime, dbSizeBytes: original.length,
      calls: [{
        provider: 'cursor', model: 'cursor-auto', inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, costUSD: 999,
        tools: [], bashCommands: [], timestamp: `${date}T12:00:00.000Z`, speed: 'standard',
        deduplicationKey: 'cursor:legacy', userMessage: '', sessionId: 'legacy',
      }],
    }))
    const migrated = report(null)
    expect(migrated.cost).toBeCloseTo(autoCost, 8)
    expect(migrated.stderr).toContain(unknown)
    const rewritten = JSON.parse(await readFile(legacyPath, 'utf8'))
    expect(rewritten.version).toBe(3)
    expect(rewritten.calls.map((c: { pricingModel: string }) => c.pricingModel).sort())
      .toEqual(['claude-sonnet-4-5', 'claude-sonnet-4-5', unknown])
  })
})
