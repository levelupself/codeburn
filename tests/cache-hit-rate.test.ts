import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToString } from 'ink'
import stripAnsi from 'strip-ansi'

import { Overview, ModelBreakdown } from '../src/dashboard.js'
import { aggregateModelStats, computeComparison } from '../src/compare-stats.js'
import { aggregateProjectsIntoDays, buildPeriodDataFromDays } from '../src/day-aggregator.js'
import { buildMenubarPayload } from '../src/menubar-json.js'
import type { ClassifiedTurn, ProjectSummary, SessionSummary, TokenUsage } from '../src/types.js'

// One synthetic call per fixture. The JSON report counterpart (same token counts, real CLI)
// lives in tests/cli-report-quality.test.ts.
const MODEL = 'claude-sonnet-4-5'
const TIMESTAMP = '2026-04-14T10:00:00Z'

function usage(fresh: number, read: number, write: number): TokenUsage {
  return {
    inputTokens: fresh,
    outputTokens: 10,
    cacheCreationInputTokens: write,
    cacheReadInputTokens: read,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    webSearchRequests: 0,
  }
}

function fixture(fresh: number, read: number, write: number): ProjectSummary[] {
  const tokens = usage(fresh, read, write)
  const turn: ClassifiedTurn = {
    timestamp: TIMESTAMP,
    sessionId: 's1',
    category: 'coding',
    retries: 0,
    hasEdits: false,
    userMessage: '',
    assistantCalls: [{
      provider: 'claude', model: MODEL, usage: tokens, costUSD: 1,
      tools: [], mcpTools: [], skills: [], hasAgentSpawn: false, hasPlanMode: false,
      speed: 'standard', timestamp: TIMESTAMP, bashCommands: [], deduplicationKey: 'k1',
    }],
  }
  const session: SessionSummary = {
    sessionId: 's1',
    project: 'p',
    firstTimestamp: TIMESTAMP,
    lastTimestamp: TIMESTAMP,
    totalCostUSD: 1,
    totalInputTokens: fresh,
    totalOutputTokens: 10,
    totalCacheReadTokens: read,
    totalCacheWriteTokens: write,
    apiCalls: 1,
    turns: [turn],
    modelBreakdown: { [MODEL]: { calls: 1, costUSD: 1, tokens } },
    toolBreakdown: {},
    mcpBreakdown: {},
    bashBreakdown: {},
    categoryBreakdown: {} as SessionSummary['categoryBreakdown'],
    skillBreakdown: {},
  }
  return [{ project: 'p', projectPath: '/p', sessions: [session], totalCostUSD: 1, totalApiCalls: 1 }]
}

function dashboardOverviewCacheHit(projects: ProjectSummary[]): string {
  const out = stripAnsi(renderToString(React.createElement(Overview, { projects, label: 'Today', width: 120 }), { columns: 120 }))
  return out.match(/([\d.]+%) cache hit/)![1]!
}

function dashboardModelCacheCell(projects: ProjectSummary[]): string {
  const out = stripAnsi(renderToString(React.createElement(ModelBreakdown, { projects, pw: 80, bw: 10 }), { columns: 80 }))
  const row = out.split('\n').find(line => line.includes(MODEL.slice(0, 14)))!
  // Row cells after the model name: cost, cache, calls.
  return row.slice(row.indexOf(MODEL.slice(0, 14)) + 14).trim().split(/\s+/)[1]!
}

function compareCacheHit(projects: ProjectSummary[]): number | null {
  const [stats] = aggregateModelStats(projects)
  return computeComparison(stats!, stats!).find(r => r.label === 'Cache hit rate')!.valueA
}

function menubarCacheHit(projects: ProjectSummary[]): number {
  const period = buildPeriodDataFromDays(aggregateProjectsIntoDays(projects), 'Today')
  return buildMenubarPayload(period, [], null).current.cacheHitPercent
}

describe('cache hit rate is cache reads / (fresh input + cache reads) on every surface', () => {
  it('excludes cache writes from the denominator (100 fresh, 100 read, 100 written -> 50%)', () => {
    const projects = fixture(100, 100, 100)
    expect(menubarCacheHit(projects)).toBeCloseTo(50)
    expect(dashboardOverviewCacheHit(projects)).toBe('50.0%')
    expect(dashboardModelCacheCell(projects)).toBe('50.0%')
    expect(compareCacheHit(projects)).toBeCloseTo(50)
  })

  it('reports full hit rate when every non-written input token is a cache read', () => {
    const projects = fixture(0, 100, 100)
    expect(menubarCacheHit(projects)).toBeCloseTo(100)
    expect(dashboardOverviewCacheHit(projects)).toBe('100.0%')
    expect(dashboardModelCacheCell(projects)).toBe('100.0%')
    expect(compareCacheHit(projects)).toBeCloseTo(100)
  })

  it('treats cache writes alone as no hit-rate data, keeping each surface no-data presentation', () => {
    const projects = fixture(0, 0, 100)
    expect(menubarCacheHit(projects)).toBe(0)
    expect(dashboardOverviewCacheHit(projects)).toBe('0.0%')
    expect(dashboardModelCacheCell(projects)).toBe('-')
    expect(compareCacheHit(projects)).toBeNull()
  })
})
