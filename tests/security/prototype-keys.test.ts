import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { aggregateProjectsIntoDays, buildPeriodDataFromDays } from '../../src/day-aggregator.js'
import { exportCsv } from '../../src/export.js'
import { buildMenubarPayload } from '../../src/menubar-json.js'
import { getShortModelName } from '../../src/models.js'
import type { ProjectSummary, SessionSummary } from '../../src/types.js'

// Names from local logs are data. Each must stay an ordinary key downstream of the
// parser: never select Object.prototype, read an inherited method, or drop a total.
const HOSTILE = ['__proto__', 'constructor', 'toString'] as const
const TIMESTAMP = '2026-04-16T10:00:00Z'
const COST_PER_CALL = 0.25

function expectPristinePrototype(): void {
  const probe = {} as Record<string, unknown>
  for (const key of ['calls', 'cost', 'turns', 'inputTokens']) expect(probe[key]).toBeUndefined()
  expect(typeof Object.prototype.toString).toBe('function')
  expect(Object.prototype.constructor).toBe(Object)
}

function makeCall(model: string, provider: string) {
  return {
    provider,
    model,
    usage: {
      inputTokens: 100,
      outputTokens: 10,
      cacheCreationInputTokens: 5,
      cacheReadInputTokens: 20,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      webSearchRequests: 0,
    },
    costUSD: COST_PER_CALL,
    tools: [],
    mcpTools: [],
    skills: [],
    hasAgentSpawn: false,
    hasPlanMode: false,
    speed: 'standard' as const,
    timestamp: TIMESTAMP,
    bashCommands: [],
    deduplicationKey: `dk-${model}-${provider}`,
  }
}

function makeBreakdown<T>(make: () => T): Record<string, T> {
  const out = Object.create(null) as Record<string, T>
  for (const name of HOSTILE) out[name] = make()
  return out
}

// Shaped like parser output: null-prototype breakdowns keyed by hostile names.
function hostileProject(): ProjectSummary {
  const calls = HOSTILE.map(name => makeCall(name, name))
  const session: SessionSummary = {
    sessionId: 'hostile-session',
    project: '__proto__',
    firstTimestamp: TIMESTAMP,
    lastTimestamp: TIMESTAMP,
    totalCostUSD: COST_PER_CALL * calls.length,
    totalInputTokens: 100 * calls.length,
    totalOutputTokens: 10 * calls.length,
    totalCacheReadTokens: 20 * calls.length,
    totalCacheWriteTokens: 5 * calls.length,
    apiCalls: calls.length,
    turns: [{
      userMessage: 'hi',
      timestamp: TIMESTAMP,
      sessionId: 'hostile-session',
      category: 'coding',
      retries: 0,
      hasEdits: true,
      assistantCalls: calls,
    }],
    modelBreakdown: makeBreakdown(() => ({
      calls: 1,
      costUSD: COST_PER_CALL,
      tokens: {
        inputTokens: 100, outputTokens: 10, cacheCreationInputTokens: 5, cacheReadInputTokens: 20,
        cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0,
      },
    })),
    toolBreakdown: makeBreakdown(() => ({ calls: 2 })),
    mcpBreakdown: makeBreakdown(() => ({ calls: 3 })),
    bashBreakdown: makeBreakdown(() => ({ calls: 4 })),
    categoryBreakdown: Object.assign(Object.create(null), {
      coding: { turns: 1, costUSD: COST_PER_CALL * calls.length, retries: 0, editTurns: 1, oneShotTurns: 1 },
    }),
    skillBreakdown: makeBreakdown(() => ({ turns: 1, costUSD: COST_PER_CALL, editTurns: 0, oneShotTurns: 0 })),
  }
  return {
    project: '__proto__',
    projectPath: '/synthetic/__proto__',
    sessions: [session],
    totalCostUSD: session.totalCostUSD,
    totalApiCalls: session.apiCalls,
  }
}

afterEach(() => {
  for (const key of ['calls', 'cost', 'turns', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'editTurns', 'oneShotTurns']) {
    delete (Object.prototype as Record<string, unknown>)[key]
  }
})

describe('prototype-named keys in display lookup', () => {
  it.each(HOSTILE)('getShortModelName(%j) returns the name as an ordinary string', name => {
    const display = getShortModelName(name)
    expect(typeof display).toBe('string')
    expect(display).toBe(name)
  })
})

describe('prototype-named keys in daily aggregation', () => {
  it('accumulates each hostile model and provider as its own entry', () => {
    const [day] = aggregateProjectsIntoDays([hostileProject()])
    expectPristinePrototype()
    expect(day!.calls).toBe(HOSTILE.length)
    expect(day!.cost).toBeCloseTo(COST_PER_CALL * HOSTILE.length)
    for (const name of HOSTILE) {
      expect(Object.hasOwn(day!.models, name), `model ${name}`).toBe(true)
      expect(day!.models[name]).toEqual({
        calls: 1, cost: COST_PER_CALL, inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 5,
      })
      expect(Object.hasOwn(day!.providers, name), `provider ${name}`).toBe(true)
      expect(day!.providers[name]).toEqual({ calls: 1, cost: COST_PER_CALL })
    }
  })

  it('keeps hostile names through a daily-cache JSON round trip and period totals', () => {
    const days = aggregateProjectsIntoDays([hostileProject()])
    const serialized = JSON.stringify(days)
    for (const name of HOSTILE) expect(serialized).toContain(`"${name}":{"calls":1`)
    // The daily cache reloads entries via JSON.parse; aggregate both copies together.
    const reloaded = JSON.parse(serialized) as typeof days
    const period = buildPeriodDataFromDays([...days, ...reloaded], 'Test')
    expectPristinePrototype()
    expect(period.calls).toBe(HOSTILE.length * 2)
    expect(Number.isFinite(period.cost)).toBe(true)
    expect(period.models.map(m => m.name).sort()).toEqual([...HOSTILE].sort())
    for (const m of period.models) {
      expect(m.calls).toBe(2)
      expect(m.cost).toBeCloseTo(COST_PER_CALL * 2)
    }
  })
})

describe('prototype-named keys in menubar payload', () => {
  it('keeps provider and model names as ordinary keys', () => {
    const period = buildPeriodDataFromDays(aggregateProjectsIntoDays([hostileProject()]), 'Today')
    const payload = buildMenubarPayload(period, HOSTILE.map(name => ({ name, cost: 1 })), null)
    expectPristinePrototype()
    for (const name of HOSTILE) {
      expect(Object.hasOwn(payload.current.providers, name.toLowerCase()), `provider ${name}`).toBe(true)
      expect(payload.current.providers[name.toLowerCase()]).toBe(1)
    }
    const reparsed = JSON.parse(JSON.stringify(payload)).current.providers as Record<string, number>
    expect(Object.entries(reparsed).sort()).toEqual(HOSTILE.map(n => [n.toLowerCase(), 1]).sort())
  })
})

describe('prototype-named keys in CSV export', () => {
  let dir: string
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'codeburn-proto-export-')) })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  it('exports one row per hostile model, tool and command with its own counts', async () => {
    const folder = await exportCsv([{ label: '30 Days', projects: [hostileProject()] }], join(dir, 'out'))
    expectPristinePrototype()
    const models = await readFile(join(folder, 'models.csv'), 'utf-8')
    const tools = await readFile(join(folder, 'tools.csv'), 'utf-8')
    const shell = await readFile(join(folder, 'shell-commands.csv'), 'utf-8')
    for (const name of HOSTILE) {
      expect(models).toMatch(new RegExp(`^30 Days,${name},0\\.25,33\\.33,1,100,10,20,5$`, 'm'))
      expect(tools).toMatch(new RegExp(`^${name},2,33\\.33$`, 'm'))
      expect(shell).toMatch(new RegExp(`^${name},4,33\\.33$`, 'm'))
    }
  })
})
