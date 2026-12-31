import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { createTestHome, runCli } from './helpers/test-home.js'

// The isolated-home preload makes every fetch reject, so FX rates are only available
// from a cache file the test writes itself.
let home: string
function run(args: string[]) {
  const result = runCli(home, args, { cacheDir: join(home, 'cache') })
  expect(result.status, result.stderr).toBe(0)
  return result
}
function report() {
  const result = run(['report', '--provider', 'codex', '--format', 'json'])
  return { data: JSON.parse(result.stdout), stderr: result.stderr }
}
async function setPreference(code: string) {
  await mkdir(join(home, '.config/codeburn'), { recursive: true })
  await writeFile(join(home, '.config/codeburn/config.json'), JSON.stringify({ currency: { code } }))
}
async function cacheRate(code: string, rate: number) {
  await mkdir(join(home, '.cache/codeburn'), { recursive: true })
  await writeFile(join(home, '.cache/codeburn/exchange-rate.json'), JSON.stringify({ timestamp: Date.now(), code, rate }))
}

beforeEach(async () => {
  home = await createTestHome('cli-currency-')
  const timestamp = new Date().toISOString()
  const dir = join(home, '.codex/sessions', ...timestamp.slice(0, 10).split('-'))
  await mkdir(dir, { recursive: true })
  const records = [
    { type: 'session_meta', timestamp, payload: { session_id: 'fx', originator: 'codex-cli', cwd: '/synthetic/fx', model: 'gpt-5' } },
    { type: 'response_item', timestamp, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'synthetic request' }] } },
    { type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
      last_token_usage: { input_tokens: 1_000_000, output_tokens: 100_000 }, total_token_usage: { total_tokens: 1_100_000 },
    } } },
  ]
  await writeFile(join(dir, 'rollout-fx.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n')
})
afterEach(async () => { await rm(home, { recursive: true, force: true }) })

// Each case starts multiple CLI processes; allow for startup under CI load.
describe('CLI currency conversion', { timeout: 30_000 }, () => {
  it('reports USD, not a 1:1 "converted" amount, when the rate is unavailable', async () => {
    const baseline = report().data
    expect(baseline.currency).toBe('USD')
    expect(baseline.overview.cost).toBeGreaterThan(0)

    await setPreference('EUR')
    const { data, stderr } = report()
    expect(data.currency).toBe('USD')
    expect(data.overview.cost).toBe(baseline.overview.cost)
    expect(stderr).toMatch(/codeburn: warning: .*EUR.*shown in USD/)

    const status = JSON.parse(run(['status', '--format', 'json', '--provider', 'codex']).stdout)
    expect(status.currency).toBe('USD')
    expect(status.today.cost).toBe(baseline.overview.cost)

    const shown = run(['currency']).stdout
    expect(shown).toContain('EUR')
    expect(shown).toMatch(/unavailable/)
    expect(shown).not.toContain('1 USD = 1 EUR')
  })

  it('clears the unavailable-rate warning when resetting to USD', async () => {
    await setPreference('EUR')

    const reset = run(['currency', '--reset'])
    expect(reset.stdout).toContain('Currency reset to USD.')
    expect(reset.stderr).not.toMatch(/exchange rate/)

    const status = run(['currency'])
    expect(status.stdout).toContain('Currency: USD (default)')
    expect(status.stderr).not.toMatch(/exchange rate/)
  })

  it('keeps converted output unchanged when a rate is available', async () => {
    const baseline = report().data
    await setPreference('EUR')
    await cacheRate('EUR', 0.5)
    const { data, stderr } = report()
    expect(data.currency).toBe('EUR')
    expect(data.overview.cost).toBe(Math.round(baseline.overview.cost * 0.5 * 100) / 100)
    expect(stderr).not.toMatch(/exchange rate/)
    expect(run(['currency']).stdout).toContain('1 USD = 0.5 EUR')
  })
})
