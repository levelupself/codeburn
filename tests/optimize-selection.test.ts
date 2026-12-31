import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdirSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'

vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os')
  const fs = await vi.importActual<typeof import('fs')>('fs')
  const fakeHome = fs.mkdtempSync(actual.tmpdir() + '/codeburn-optimize-selection-')
  process.env['CODEBURN_TEST_SELECTION_HOME'] = fakeHome
  return { ...actual, homedir: () => fakeHome }
})

const FAKE_HOME = process.env['CODEBURN_TEST_SELECTION_HOME']!

import { scanAndDetect, optimizeResultCacheSize } from '../src/optimize.js'
import { parseAllSessions, clearSessionCache, filterProjectsByName } from '../src/parser.js'
import type { DateRange, ProjectSummary } from '../src/types.js'

// Optimize receives the selected projects (provider, project and date filters already
// applied). Transcript-derived findings must come only from those selected Claude
// transcripts, and the result cache must not hand one selection's findings to another.

const JUNK_PROJECT = '-repo-junk'
const DUPE_PROJECT = '-repo-dupe'
const JUNK_TITLE = 'Claude is reading build/dependency folders'
const DUPE_TITLE = 'Claude is re-reading the same files'

let prevConfigDir: string | undefined
let range: DateRange

function writeSession(project: string, sessionId: string, cwd: string, readPaths: string[], extraTools: Array<Record<string, unknown>> = []): void {
  const dir = join(FAKE_HOME, '.claude', 'projects', project)
  mkdirSync(dir, { recursive: true })
  // Five days ago keeps every call in the baseline window, so the trend stays active.
  const base = Date.now() - 5 * 24 * 60 * 60 * 1000
  const lines: Array<Record<string, unknown>> = [
    { type: 'user', sessionId, cwd, timestamp: new Date(base).toISOString(), message: { role: 'user', content: 'go' } },
  ]
  readPaths.forEach((filePath, i) => {
    const tools: Array<Record<string, unknown>> = [
      { type: 'tool_use', id: `${sessionId}-read-${i}`, name: 'Read', input: { file_path: filePath } },
    ]
    if (i === 0) tools.push(...extraTools)
    lines.push({
      type: 'assistant',
      sessionId,
      cwd,
      version: '2.1.0',
      timestamp: new Date(base + (i + 1) * 1000).toISOString(),
      message: {
        id: `${sessionId}-msg-${i}`,
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: tools,
        usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    })
  })
  writeFileSync(join(dir, `${sessionId}.jsonl`), lines.map(l => JSON.stringify(l)).join('\n') + '\n')
}

function titles(findings: Array<{ title: string }>): string[] {
  return findings.map(f => f.title)
}

/// A project with the same shape as a parsed Claude project but whose calls came
/// from another provider, as a provider-filtered selection would deliver it.
function asCodexProject(project: ProjectSummary): ProjectSummary {
  const clone = structuredClone(project)
  for (const session of clone.sessions) {
    session.sessionId = `codex-${session.sessionId}`
    for (const turn of session.turns) {
      for (const call of turn.assistantCalls) call.provider = 'codex'
    }
  }
  return clone
}

beforeAll(() => {
  prevConfigDir = process.env['CLAUDE_CONFIG_DIR']
  process.env['CLAUDE_CONFIG_DIR'] = join(FAKE_HOME, '.claude')
  clearSessionCache()

  // Equal call counts and costs: only the waste pattern differs between the projects.
  writeSession(JUNK_PROJECT, 'sess-junk', '/repo/junk', [
    '/repo/junk/node_modules/a/index.js',
    '/repo/junk/node_modules/b/index.js',
    '/repo/junk/node_modules/c/index.js',
    '/repo/junk/node_modules/d/index.js',
    '/repo/junk/node_modules/e/index.js',
    '/repo/junk/src/main.ts',
  ])
  writeSession(DUPE_PROJECT, 'sess-dupe', '/repo/dupe', Array(6).fill('/repo/dupe/src/app.ts'), [
    { type: 'tool_use', id: 'agent-1', name: 'Agent', input: { subagent_type: 'helper', prompt: 'x' } },
  ])

  // Global ~/.claude setup: `helper` is invoked only in the dupe project; `ghost` never.
  mkdirSync(join(FAKE_HOME, '.claude', 'agents'), { recursive: true })
  writeFileSync(join(FAKE_HOME, '.claude', 'agents', 'helper.md'), '# helper')
  writeFileSync(join(FAKE_HOME, '.claude', 'agents', 'ghost.md'), '# ghost')

  const now = new Date()
  range = { start: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000), end: now }
})

afterAll(() => {
  if (prevConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR']
  else process.env['CLAUDE_CONFIG_DIR'] = prevConfigDir
  clearSessionCache()
  rmSync(FAKE_HOME, { recursive: true, force: true })
})

describe('scanAndDetect follows the selected data', () => {
  it('reports both projects\' waste for the full selection', async () => {
    const all = await parseAllSessions(range, 'claude')
    expect(all.map(p => p.project).sort()).toEqual([DUPE_PROJECT, JUNK_PROJECT])
    expect(all[0]!.totalApiCalls).toBe(all[1]!.totalApiCalls)

    const result = await scanAndDetect(all, range)
    expect(titles(result.findings)).toEqual(expect.arrayContaining([JUNK_TITLE, DUPE_TITLE]))
  })

  it('returns each project\'s own findings when equal-sized selections alternate within the cache TTL', async () => {
    const all = await parseAllSessions(range, 'claude')
    const junkOnly = filterProjectsByName(all, ['junk'])
    const dupeOnly = filterProjectsByName(all, ['dupe'])

    for (let round = 0; round < 2; round++) {
      const junk = titles((await scanAndDetect(junkOnly, range)).findings)
      expect(junk).toContain(JUNK_TITLE)
      expect(junk).not.toContain(DUPE_TITLE)

      const dupe = titles((await scanAndDetect(dupeOnly, range)).findings)
      expect(dupe).toContain(DUPE_TITLE)
      expect(dupe).not.toContain(JUNK_TITLE)
    }
  })

  it('does not attribute Claude transcript waste to a non-Claude selection', async () => {
    const all = await parseAllSessions(range, 'claude')
    // Same project names as the Claude projects, as merged provider output can produce.
    const codexOnly = all.map(asCodexProject)

    const found = titles((await scanAndDetect(codexOnly, range)).findings)
    expect(found).not.toContain(JUNK_TITLE)
    expect(found).not.toContain(DUPE_TITLE)
  })

  it('keeps global ~/.claude setup checks meaning "never invoked in this period"', async () => {
    const all = await parseAllSessions(range, 'claude')
    const selections = [all, filterProjectsByName(all, ['junk']), all.map(asCodexProject)]

    for (const selection of selections) {
      const ghost = (await scanAndDetect(selection, range)).findings.find(f => f.title.includes('custom agent'))
      expect(ghost?.title).toBe('1 custom agent you never use')
      expect(ghost?.explanation).toContain('ghost')
      expect(ghost?.explanation).not.toContain('helper')
    }
  })

  it('bounds the result cache across many distinct selections', async () => {
    const all = await parseAllSessions(range, 'claude')
    for (let i = 0; i < 40; i++) {
      const shifted: DateRange = { start: new Date(range.start.getTime() - i * 1000), end: range.end }
      await scanAndDetect(all, shifted)
    }
    expect(optimizeResultCacheSize()).toBeLessThanOrEqual(16)
  })
})
