import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import stripAnsi from 'strip-ansi'

// Project, model, tool and shell-command names straight from local logs. Each must survive
// parsing, aggregation, JSON output, the daily cache and the dashboard as an ordinary name.
const HOSTILE = ['__proto__', 'constructor', 'toString'] as const

const PRICED = 'claude-sonnet-4-5'
const PRICED_DISPLAY = 'Sonnet 4.5'

let home: string
const baseArgs = ['--require', resolve('tests/fixtures/offline-home.cjs'), '--import', 'tsx', 'src/cli.ts']
function env() {
  return { ...process.env, HOME: home, CODEBURN_CACHE_DIR: join(home, 'cache'), TZ: 'UTC', CODEBURN_TZ: 'UTC',
    NODE_OPTIONS: '', CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
    XDG_DATA_HOME: join(home, '.local/share'), FACTORY_DIR: join(home, '.factory'),
    QWEN_DATA_DIR: join(home, '.qwen'), GOOSE_PATH_ROOT: join(home, '.goose') }
}
function cli(args: string[]) {
  const result = spawnSync(process.execPath, [...baseArgs, ...args], { env: env(), encoding: 'utf8', timeout: 30_000 })
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-proto-keys-'))
  const timestamp = new Date().toISOString()
  for (const name of HOSTILE) {
    const dir = join(home, '.claude/projects', name)
    await mkdir(dir, { recursive: true })
    const usage = { input_tokens: 1_000_000, output_tokens: 100_000 }
    await writeFile(join(dir, `${name}.jsonl`), [
      { type: 'user', sessionId: name, cwd: `/synthetic/${name}`, timestamp, message: { role: 'user', content: 'go' } },
      // Unpriced hostile model: an ordinary zero-cost row, never an inherited value.
      { type: 'assistant', sessionId: name, cwd: `/synthetic/${name}`, timestamp, message: {
        id: `${name}-hostile`, model: name, role: 'assistant', usage,
        content: [
          { type: 'tool_use', id: `${name}-tool`, name, input: {} },
          { type: 'tool_use', id: `${name}-bash`, name: 'Bash', input: { command: `/x/${name}` } },
        ],
      } },
      // A priced call per project, so totals carry real amounts, not only zeroes.
      { type: 'assistant', sessionId: name, cwd: `/synthetic/${name}`, timestamp, message: {
        id: `${name}-priced`, model: PRICED, role: 'assistant', usage, content: [],
      } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n')
  }
})
afterEach(async () => { await rm(home, { recursive: true, force: true }) })

describe('prototype-named keys through the CLI', { timeout: 60_000 }, () => {
  it('stores, lists, prices and removes a model alias for each hostile name', () => {
    const missing = spawnSync(process.execPath, [...baseArgs, 'model-alias', '--remove', 'toString'], { env: env(), encoding: 'utf8', timeout: 30_000 })
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain('Alias not found: toString')
    for (const name of HOSTILE) cli(['model-alias', name, PRICED])
    const listed = cli(['model-alias', '--list'])
    for (const name of HOSTILE) expect(listed).toContain(`${name} -> ${PRICED}`)
    const data = JSON.parse(cli(['report', '--provider', 'claude', '--format', 'json', '--period', 'today']))
    expect(data.models).toEqual([expect.objectContaining({ name: PRICED_DISPLAY, calls: HOSTILE.length * 2 })])
    expect(data.dataQuality).toMatchObject({ unpricedCalls: 0, costComplete: true })
    for (const name of HOSTILE) cli(['model-alias', '--remove', name])
    expect(cli(['model-alias', '--list'])).toContain('No model aliases configured.')
  })

  it('reports each hostile name as its own row with finite totals', () => {
    const data = JSON.parse(cli(['report', '--provider', 'claude', '--format', 'json', '--period', 'today']))
    const sorted = (rows: { name: string }[]) => rows.map(r => r.name).sort()
    const expected = [...HOSTILE].sort()
    expect(data.overview.calls).toBe(HOSTILE.length * 2)
    expect(Number.isFinite(data.overview.cost)).toBe(true)
    expect(data.overview.cost).toBeGreaterThan(0)
    expect(sorted(data.projects)).toEqual(expected)
    for (const project of data.projects) expect(project.cost).toBeCloseTo(data.overview.cost / HOSTILE.length)
    expect(sorted(data.models)).toEqual([...expected, PRICED_DISPLAY].sort())
    for (const model of data.models) {
      expect(model.calls).toBe(model.name === PRICED_DISPLAY ? HOSTILE.length : 1)
      expect(model.cost).toBe(model.name === PRICED_DISPLAY ? data.overview.cost : 0)
    }
    expect(data.tools.filter((t: { name: string }) => t.name !== 'Bash').map((t: { name: string }) => t.name).sort()).toEqual(expected)
    expect(sorted(data.shellCommands)).toEqual(expected)
    for (const row of [...data.tools, ...data.shellCommands]) expect(row.calls).toBe(row.name === 'Bash' ? HOSTILE.length : 1)
  })

  it('keeps hostile model totals through the daily cache on cold and warm runs', () => {
    for (let pass = 0; pass < 2; pass++) {
      const payload = JSON.parse(cli(['status', '--format', 'menubar-json', '--no-optimize', '--period', 'today']))
      expect(payload.current.calls).toBe(HOSTILE.length * 2)
      expect(Number.isFinite(payload.current.cost)).toBe(true)
      expect(payload.current.cost).toBeGreaterThan(0)
      const models = payload.current.topModels.filter((m: { name: string }) => m.name !== PRICED)
      expect(models.map((m: { name: string }) => m.name).sort()).toEqual([...HOSTILE].sort())
      for (const model of models) expect(model).toMatchObject({ calls: 1, cost: 0 })
    }
  })

  it('rebuilds version-5 historical aggregates and preserves their backup', async () => {
    const timestamp = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString()
    const date = timestamp.slice(0, 10)
    for (const name of HOSTILE) {
      const path = join(home, '.claude/projects', name, `${name}.jsonl`)
      const rows = (await readFile(path, 'utf8')).trim().split('\n')
        .map(line => ({ ...JSON.parse(line), timestamp }))
      await writeFile(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    }
    const args = ['status', '--format', 'menubar-json', '--no-optimize', '--period', 'all']
    const baseline = JSON.parse(cli(args))
    const cachePath = join(home, 'cache/daily-cache.json')
    const legacy = JSON.parse(await readFile(cachePath, 'utf8'))
    legacy.version = 5
    for (const day of legacy.days) {
      for (const name of HOSTILE) delete day.models[name]
    }
    await writeFile(cachePath, JSON.stringify(legacy))

    for (let pass = 0; pass < 2; pass++) {
      const payload = JSON.parse(cli(args))
      expect(payload.current.calls).toBe(HOSTILE.length * 2)
      expect(payload.current.cost).toBeGreaterThan(0)
      expect(payload.current.cost).toBe(baseline.current.cost)
      const historical = payload.history.daily.find((day: { date: string }) => day.date === date)
      expect(historical.calls).toBe(HOSTILE.length * 2)
      for (const models of [payload.current.topModels, historical.topModels]) {
        expect(models.map((model: { name: string }) => model.name).sort()).toEqual([...HOSTILE, PRICED].sort())
        for (const name of HOSTILE) {
          expect(models.find((model: { name: string }) => model.name === name)).toMatchObject({ calls: 1, cost: 0 })
        }
      }
      const rebuilt = JSON.parse(await readFile(cachePath, 'utf8'))
      expect(rebuilt.version).toBe(6)
      expect(rebuilt.pricingContext).toBe(legacy.pricingContext)
      for (const name of HOSTILE) {
        expect(rebuilt.days.find((day: { date: string }) => day.date === date).models[name]).toMatchObject({ calls: 1, cost: 0 })
      }
    }
    expect(JSON.parse(await readFile(`${cachePath}.v5.bak`, 'utf8'))).toEqual(legacy)
  })

  it('renders hostile names in the dashboard without inherited values', async () => {
    const child = spawn(process.execPath, [
      '--require', resolve('tests/fixtures/interactive-tty.cjs'), ...baseArgs,
      'report', '--provider', 'claude', '--period', 'today', '--refresh', '0',
    ], { env: { ...env(), CI: 'true', CONTINUOUS_INTEGRATION: 'true' }, stdio: ['pipe', 'pipe', 'pipe'] })
    let output = ''
    let stderr = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const exited = new Promise<number | null>(resolve => child.once('exit', resolve))
    try {
      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(() => { cleanup(); reject(new Error(`dashboard did not render: ${stripAnsi(output)} ${stderr}`)) }, 20_000)
        const check = () => {
          if (stripAnsi(output).includes('By Model') && stripAnsi(output).includes('Shell Commands')) { cleanup(); resolve() }
        }
        const cleanup = () => { clearTimeout(deadline); child.stdout.off('data', check) }
        child.stdout.on('data', check)
      })
      child.stdin.write('q')
      expect(await exited).toBe(0)
    } finally {
      if (child.exitCode === null) child.kill()
      await exited
    }
    const plain = stripAnsi(output)
    for (const name of HOSTILE) {
      // Project row, model row, tool row and shell-command row each show the name.
      expect(plain.split(name).length - 1, `${name} occurrences`).toBeGreaterThanOrEqual(4)
    }
    expect(plain).not.toMatch(/native code|\[object Object\]|NaN/)
  })
})
