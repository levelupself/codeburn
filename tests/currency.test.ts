import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

type CurrencyModule = typeof import('../src/currency.js')

let home: string
let originalHome: string | undefined
let currency: CurrencyModule

const ratePath = () => join(home, '.cache', 'codeburn', 'exchange-rate.json')

async function setPreference(code: string, symbol?: string) {
  await mkdir(join(home, '.config', 'codeburn'), { recursive: true })
  await writeFile(join(home, '.config', 'codeburn', 'config.json'),
    JSON.stringify({ currency: { code, ...(symbol ? { symbol } : {}) } }))
}

function rateResponse(code: string, rate: unknown) {
  return new Response(JSON.stringify({ rates: { [code]: rate } }), { status: 200 })
}

function expectUsdFallback(requested: string) {
  expect(currency.getCurrency()).toEqual({ code: 'USD', rate: 1, symbol: '$' })
  expect(currency.getCostColumnHeader()).toBe('Cost (USD)')
  expect(currency.formatCost(100)).toBe('$100.00')
  expect(currency.convertCost(100)).toBe(100)
  expect(currency.getCurrencyFallback()).toMatchObject({ requested })
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-currency-'))
  originalHome = process.env['HOME']
  process.env['HOME'] = home
  vi.resetModules()
  currency = await import('../src/currency.js')
})

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  if (originalHome === undefined) delete process.env['HOME']
  else process.env['HOME'] = originalHome
  await rm(home, { recursive: true, force: true })
})

describe('currency conversion failures', () => {
  it('falls back to labelled USD when the rate fetch is rejected', async () => {
    await setPreference('EUR')
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down') }))
    await currency.loadCurrency()
    expectUsdFallback('EUR')
    expect(currency.getCurrencyFallback()?.reason).toContain('network down')
    expect(existsSync(ratePath())).toBe(false)
    // The saved preference is untouched so a later successful lookup restores it.
    const config = JSON.parse(await readFile(join(home, '.config', 'codeburn', 'config.json'), 'utf8'))
    expect(config.currency.code).toBe('EUR')
  })

  it('falls back to labelled USD on an HTTP error', async () => {
    await setPreference('EUR')
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 503 })))
    await currency.loadCurrency()
    expectUsdFallback('EUR')
    expect(currency.getCurrencyFallback()?.reason).toContain('503')
  })

  it.each([0, -1, 'abc', null, Number.POSITIVE_INFINITY])('falls back to labelled USD on an invalid rate (%s)', async (bad) => {
    await setPreference('EUR', '€')
    vi.stubGlobal('fetch', vi.fn(async () => rateResponse('EUR', bad)))
    await currency.loadCurrency()
    expectUsdFallback('EUR')
    expect(existsSync(ratePath())).toBe(false)
  })

  it('bounds the rate fetch with a timeout', async () => {
    await setPreference('EUR')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    }))
    vi.stubGlobal('fetch', fetchMock)
    let settled = false
    const pending = currency.loadCurrency().finally(() => { settled = true })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await vi.advanceTimersByTimeAsync(currency.FX_FETCH_TIMEOUT_MS + 1)
    await pending
    expect(settled).toBe(true)
    expectUsdFallback('EUR')
    expect(currency.getCurrencyFallback()?.reason).toMatch(/timed out/)
  })

  it('keeps a valid fetched rate when the cache write fails', async () => {
    await setPreference('EUR')
    // A regular file where the cache directory should be makes mkdir fail.
    await writeFile(join(home, '.cache'), 'not a directory')
    vi.stubGlobal('fetch', vi.fn(async () => rateResponse('EUR', 0.9)))
    await currency.loadCurrency()
    expect(currency.getCurrency()).toMatchObject({ code: 'EUR', rate: 0.9 })
    expect(currency.getCurrencyFallback()).toBeNull()
    expect(currency.convertCost(100)).toBe(90)
  })
})

describe('currency conversion success', () => {
  it('uses a fresh cached rate without fetching', async () => {
    await setPreference('GBP')
    await mkdir(join(home, '.cache', 'codeburn'), { recursive: true })
    await writeFile(ratePath(), JSON.stringify({ timestamp: Date.now(), code: 'GBP', rate: 0.8 }))
    const fetchMock = vi.fn(async () => { throw new Error('should not fetch') })
    vi.stubGlobal('fetch', fetchMock)
    await currency.loadCurrency()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(currency.getCurrency()).toEqual({ code: 'GBP', rate: 0.8, symbol: '£' })
    expect(currency.getCurrencyFallback()).toBeNull()
    expect(currency.getCostColumnHeader()).toBe('Cost (GBP)')
  })

  it('fetches, caches and applies a rate', async () => {
    await setPreference('EUR')
    vi.stubGlobal('fetch', vi.fn(async () => rateResponse('EUR', 0.5)))
    await currency.loadCurrency()
    expect(currency.getCurrency()).toEqual({ code: 'EUR', rate: 0.5, symbol: '€' })
    expect(JSON.parse(await readFile(ratePath(), 'utf8'))).toMatchObject({ code: 'EUR', rate: 0.5 })
  })

  it('switches currencies and clears a fallback when switching to USD', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('GBP')) return rateResponse('GBP', 0.8)
      throw new Error('EUR unavailable')
    }))
    await currency.switchCurrency('GBP')
    expect(currency.getCurrency()).toMatchObject({ code: 'GBP', rate: 0.8 })
    await currency.switchCurrency('EUR')
    expectUsdFallback('EUR')
    await currency.switchCurrency('USD')
    expect(currency.getCurrency()).toEqual({ code: 'USD', rate: 1, symbol: '$' })
    expect(currency.getCurrencyFallback()).toBeNull()
  })

  it('recovers after a failed lookup', async () => {
    await setPreference('EUR')
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(rateResponse('EUR', 0.5))
    vi.stubGlobal('fetch', fetchMock)
    await currency.loadCurrency()
    expectUsdFallback('EUR')
    await currency.loadCurrency()
    expect(currency.getCurrency()).toEqual({ code: 'EUR', rate: 0.5, symbol: '€' })
    expect(currency.getCurrencyFallback()).toBeNull()
  })
})
