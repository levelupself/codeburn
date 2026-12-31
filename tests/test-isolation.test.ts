import { spawnSync } from 'node:child_process'
import { existsSync, readdir as readdirCallback, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { get } from 'node:https'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

import { parseAllSessions } from '../src/parser.js'
import { getAllProviders } from '../src/providers/index.js'
import { openDatabase } from '../src/sqlite.js'
import { HOME_VARS, PATH_OVERRIDE_VARS, hostHome, repoRoot, takeIsolationViolations } from './helpers/test-home.js'

function inside(target: string, root: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

describe('synthetic home isolation', () => {
  it('points home and every home-derived variable at the synthetic test root', () => {
    const home = homedir()
    expect(home).toBe(process.env['HOME'])
    expect(home).not.toBe(hostHome())
    expect(inside(home, process.env['CODEBURN_TEST_ROOT']!)).toBe(true)
    for (const name of HOME_VARS) expect(inside(process.env[name]!, home), name).toBe(true)
    for (const name of PATH_OVERRIDE_VARS) expect(process.env[name], name).toBeUndefined()
  })

  it('finds no sessions through any provider default root, Desktop and Cursor included', async () => {
    for (const provider of await getAllProviders()) {
      expect(await provider.discoverSessions(), provider.name).toEqual([])
    }
    expect(await parseAllSessions({ start: new Date(0), end: new Date(Date.now() + 86_400_000) })).toEqual([])
  })

  it('fails and records filesystem and SQLite access to the host home, even when swallowed', async () => {
    const projects = join(hostHome(), '.claude', 'projects')
    const rollout = join(hostHome(), '.codex', 'sessions', 'rollout.jsonl')
    const cursorDb = join(hostHome(), '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb')
    expect(() => readdirSync(projects)).toThrow('test isolation: access to host home path')
    await expect(readFile(rollout)).rejects.toThrow('test isolation: access to host home path')
    expect(existsSync(cursorDb)).toBe(false)
    expect(() => openDatabase(cursorDb)).toThrow('test isolation: access to host home path')
    const error = await new Promise(resolve => readdirCallback(projects, resolve))
    expect(error).toMatchObject({ message: expect.stringContaining('test isolation: access to host home path') })
    expect(takeIsolationViolations()).toEqual([projects, rollout, cursorDb, cursorDb, projects])
  })

  it('allows the repository, temporary roots and tooling probes above the repository', () => {
    expect(existsSync(join(repoRoot, 'package.json'))).toBe(true)
    expect(existsSync(tmpdir())).toBe(true)
    existsSync(join(dirname(repoRoot), 'pnpm-workspace.yaml'))
    existsSync(join(dirname(repoRoot), 'node_modules', 'missing-package', 'package.json'))
    expect(takeIsolationViolations()).toEqual([])
  })

  it('restores process hooks after clean and failing teardown and supports reinstallation', () => {
    const run = spawnSync(process.execPath, ['tests/fixtures/isolation/teardown.cjs'], {
      cwd: repoRoot, env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8', timeout: 30_000,
    })
    expect(run.error).toBeUndefined()
    expect(run.status, run.stdout + run.stderr).toBe(0)
  })

  it('makes network attempts fail locally', async () => {
    await expect(fetch('https://example.invalid/')).rejects.toThrow('test: network disabled')
    expect(() => get('https://example.invalid/')).toThrow('test: network disabled')
  })
})
