import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import chalk from 'chalk'
import { homedir } from 'os'

import { runOptimize, scanAndDetect } from '../src/optimize.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import type { DateRange, ProjectSummary } from '../src/types.js'
import { APP_PROJECT, LEAN_PROJECT, SVC_PROJECT, writeLeanFixture, writeWasteFixture } from './helpers/optimize-fixture.js'

// The exact terminal report `codeburn optimize` prints, colors included, for fixed fixtures.
// The clock is pinned so recent-window trends and outlier dates never depend on the run day.

// This file's synthetic home (tests/setup/isolated-home.ts), removed after the file.
const HOME = homedir()
const NOW = Date.UTC(2026, 2, 31, 12, 0, 0)
const RANGE: DateRange = { start: new Date(NOW - 30 * 24 * 60 * 60 * 1000), end: new Date(NOW) }
const LABEL = 'Last 30 Days'

let chalkLevel: typeof chalk.level

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  chalkLevel = chalk.level
  chalk.level = 3
})

afterAll(() => {
  chalk.level = chalkLevel
  vi.useRealTimers()
  clearSessionCache()
})

/// Runs the optimize command body and returns what a terminal shows for stdout and stderr together.
async function terminalOutput(projects: ProjectSummary[]): Promise<string> {
  let out = ''
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out += args.join(' ') + '\n' })
  const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    out += String(chunk)
    return true
  })
  try {
    await runOptimize(projects, LABEL, RANGE)
  } finally {
    log.mockRestore()
    err.mockRestore()
  }
  return out
}

async function selectProjects(names: string[]): Promise<ProjectSummary[]> {
  clearSessionCache()
  const projects = (await parseAllSessions(RANGE, 'claude')).filter(p => names.includes(p.project))
  expect(projects.map(p => p.project).sort()).toEqual([...names].sort())
  return projects
}

describe('optimize terminal report', () => {
  it('says there is nothing to analyze for an empty selection', async () => {
    expect(await terminalOutput([])).toBe('\u001b[2m\u001b[22m\n\u001b[2m  No usage data found for this period.\u001b[22m\n\u001b[2m\u001b[22m\n')
  })

  it('renders a lean setup with no findings', async () => {
    writeLeanFixture(HOME, NOW)
    const output = await terminalOutput(await selectProjects([LEAN_PROJECT]))
    await expect(output).toMatchFileSnapshot('./__snapshots__/optimize-output/lean.ansi')
  })

  it('renders every detector\'s finding for a wasteful setup', async () => {
    writeWasteFixture(HOME, NOW)
    const projects = await selectProjects([APP_PROJECT, SVC_PROJECT])

    // The fixture must keep triggering each detector, or the report below stops covering it.
    const { findings } = await scanAndDetect(projects, RANGE)
    expect(findings.map(f => f.title).sort()).toEqual([
      '1 MCP server with low tool coverage',
      '1 high-cost session outlier',
      '1 skill you never use',
      '2 custom agents you never use',
      '2 slash commands you never use',
      '3 MCP servers configured but never used',
      'Claude edits more than it reads',
      'Claude is re-reading the same files',
      'Claude is reading build/dependency folders',
      'Session warmup is unusually large',
      'Shrink bash output limit',
      'Your CLAUDE.md is too long',
    ])
    expect(findings.find(f => f.title === 'Claude is reading build/dependency folders')?.trend).toBe('improving')

    const output = await terminalOutput(projects)
    await expect(output).toMatchFileSnapshot('./__snapshots__/optimize-output/waste.ansi')
  })
})
