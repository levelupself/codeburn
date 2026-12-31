import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { applyTestHome, createTestHome } from './helpers/test-home.js'

type ModelsModule = typeof import('../src/models.js')

let home: string
let restoreHome: () => void
let models: ModelsModule

const pricePath = () => join(home, '.cache', 'codeburn', 'litellm-pricing.json')

const GOOD_LIVE = { input_cost_per_token: 0.000002, output_cost_per_token: 0.00001 }
const GOOD_CACHED = {
  inputCostPerToken: 0.000002, outputCostPerToken: 0.00001, cacheWriteCostPerToken: 0.0000025,
  cacheReadCostPerToken: 0.0000002, webSearchCostPerRequest: 0.01, fastMultiplier: 1,
}

function liveResponse(body: unknown) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 })
}

function stubLive(body: unknown) {
  const fetchMock = vi.fn(async () => liveResponse(body))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

async function writeCache(cached: unknown) {
  await mkdir(join(home, '.cache', 'codeburn'), { recursive: true })
  await writeFile(pricePath(), typeof cached === 'string' ? cached : JSON.stringify(cached))
}

function expectSnapshotFallback(reason: RegExp) {
  expect(models.getPricingMetadata()).toMatchObject({ source: 'bundled-snapshot', fallback: true })
  expect(models.getPricingStaleReason()).toMatch(reason)
  // The bundled snapshot keeps pricing known models.
  expect(models.getModelCosts('claude-sonnet-4-5')?.inputCostPerToken).toBeGreaterThan(0)
}

beforeEach(async () => {
  home = await createTestHome('pricing-load-')
  restoreHome = applyTestHome(home)
  vi.resetModules()
  models = await import('../src/models.js')
})

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  restoreHome()
  await rm(home, { recursive: true, force: true })
})

describe('live price validation', () => {
  it('rejects null, string, negative and nonfinite rates instead of pricing them', async () => {
    // 1e999 is valid JSON that parses to Infinity, so it can only be sent as raw text.
    const body = `{
      "good-model": ${JSON.stringify(GOOD_LIVE)},
      "null-input": { "input_cost_per_token": null, "output_cost_per_token": 0.00001 },
      "string-output": { "input_cost_per_token": 0.000002, "output_cost_per_token": "0.00001" },
      "negative-input": { "input_cost_per_token": -0.000002, "output_cost_per_token": 0.00001 },
      "infinite-output": { "input_cost_per_token": 0.000002, "output_cost_per_token": 1e999 },
      "string-cache-read": { "input_cost_per_token": 0.000002, "output_cost_per_token": 0.00001,
        "cache_read_input_token_cost": "cheap" },
      "negative-cache-write": { "input_cost_per_token": 0.000002, "output_cost_per_token": 0.00001,
        "cache_creation_input_token_cost": -1 },
      "zero-fast": { "input_cost_per_token": 0.000002, "output_cost_per_token": 0.00001,
        "provider_specific_entry": { "fast": 0 } },
      "not-an-entry": "free"
    }`
    stubLive(body)
    await models.loadPricing()
    expect(models.getPricingMetadata()).toEqual({ source: 'live', fallback: false, reason: null })
    expect(models.getModelCosts('good-model')).not.toBeNull()

    for (const model of ['null-input', 'string-output', 'negative-input', 'infinite-output',
      'string-cache-read', 'negative-cache-write', 'zero-fast', 'not-an-entry']) {
      expect(models.getModelCosts(model), model).toBeNull()
      const cost = models.calculateCost(model, 1000, 1000, 1000, 1000, 1, 'fast')
      expect(cost, model).toBe(0)
    }
    // Rejected rates are reported as unpriced rather than read as free.
    expect(models.getUnpricedModels()).toContain('infinite-output')
  })

  it('keeps legitimate free rates and derives absent cache rates', async () => {
    stubLive({
      'free-model': { input_cost_per_token: 0, output_cost_per_token: 0,
        cache_creation_input_token_cost: 0, cache_read_input_token_cost: 0 },
      'derived-cache': { ...GOOD_LIVE, cache_creation_input_token_cost: null },
      'fast-model': { ...GOOD_LIVE, provider_specific_entry: { fast: 6 } },
    })
    await models.loadPricing()
    expect(models.getModelCosts('free-model')).toMatchObject({
      inputCostPerToken: 0, outputCostPerToken: 0, cacheWriteCostPerToken: 0, cacheReadCostPerToken: 0,
    })
    expect(models.calculateCost('free-model', 1000, 1000, 1000, 1000, 0)).toBe(0)
    expect(models.getUnpricedModels()).toEqual([])
    expect(models.getModelCosts('derived-cache')).toMatchObject({
      cacheWriteCostPerToken: GOOD_LIVE.input_cost_per_token * 1.25,
      cacheReadCostPerToken: GOOD_LIVE.input_cost_per_token * 0.1,
    })
    expect(models.getModelCosts('fast-model')?.fastMultiplier).toBe(6)
  })

  it.each([
    ['an empty table', {}],
    ['an array', []],
    ['a table with no usable rates', { 'null-input': { input_cost_per_token: null, output_cost_per_token: null } }],
  ])('falls back to the snapshot for %s', async (_label, body) => {
    stubLive(body)
    await models.loadPricing()
    expectSnapshotFallback(/no usable prices|not an object/)
  })

  it('bounds a fetch that never responds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    }))
    vi.stubGlobal('fetch', fetchMock)
    let settled = false
    const pending = models.loadPricing().finally(() => { settled = true })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await vi.advanceTimersByTimeAsync(models.PRICING_FETCH_TIMEOUT_MS + 1)
    await pending
    expect(settled).toBe(true)
    expectSnapshotFallback(/timed out/)
  })

  it('bounds a response body that stalls after the headers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // Like a real fetch, aborting the request errors a body that is still streaming.
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason))
      },
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    let settled = false
    const pending = models.loadPricing().finally(() => { settled = true })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await vi.advanceTimersByTimeAsync(models.PRICING_FETCH_TIMEOUT_MS + 1)
    await pending
    expect(settled).toBe(true)
    expectSnapshotFallback(/timed out/)
  })

  it('keeps valid live rates when the cache cannot be written', async () => {
    // A regular file where the cache directory should be makes mkdir fail.
    await writeFile(join(home, '.cache'), 'not a directory')
    process.env['CODEBURN_VERBOSE'] = '1'
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      stubLive({ 'good-model': GOOD_LIVE })
      await models.loadPricing()
    } finally {
      delete process.env['CODEBURN_VERBOSE']
    }
    expect(models.getPricingMetadata()).toEqual({ source: 'live', fallback: false, reason: null })
    expect(models.isPricingStale()).toBe(false)
    expect(models.getModelCosts('good-model')?.inputCostPerToken).toBe(GOOD_LIVE.input_cost_per_token)
    expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toMatch(/could not cache model prices/)
  })

  it('persists a fetched table that the next run accepts', async () => {
    stubLive({ 'good-model': GOOD_LIVE })
    await models.loadPricing()
    const cached = JSON.parse(await readFile(pricePath(), 'utf-8'))
    expect(cached.data['good-model']).toMatchObject({ inputCostPerToken: GOOD_LIVE.input_cost_per_token })

    vi.resetModules()
    models = await import('../src/models.js')
    const fetchMock = vi.fn(async () => { throw new Error('should not fetch') })
    vi.stubGlobal('fetch', fetchMock)
    await models.loadPricing()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(models.getPricingMetadata()).toEqual({ source: 'cache', fallback: false, reason: null })
  })
})

describe('cached price validation', () => {
  it('uses a fresh valid cache, including free rates, without fetching', async () => {
    await writeCache({ timestamp: Date.now() - 1000, data: {
      'good-model': GOOD_CACHED,
      'free-model': { ...GOOD_CACHED, inputCostPerToken: 0, outputCostPerToken: 0,
        cacheWriteCostPerToken: 0, cacheReadCostPerToken: 0, webSearchCostPerRequest: 0 },
    } })
    const fetchMock = vi.fn(async () => { throw new Error('should not fetch') })
    vi.stubGlobal('fetch', fetchMock)
    await models.loadPricing()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(models.getPricingMetadata()).toEqual({ source: 'cache', fallback: false, reason: null })
    expect(models.getModelCosts('free-model')?.inputCostPerToken).toBe(0)
  })

  const now = Date.now()
  it.each([
    ['a future timestamp', { timestamp: now + 24 * 60 * 60 * 1000, data: { 'good-model': GOOD_CACHED } }],
    ['a string timestamp', { timestamp: new Date(now).toISOString(), data: { 'good-model': GOOD_CACHED } }],
    ['a missing timestamp', { data: { 'good-model': GOOD_CACHED } }],
    ['an expired timestamp', { timestamp: now - 25 * 60 * 60 * 1000, data: { 'good-model': GOOD_CACHED } }],
    ['empty data', { timestamp: now, data: {} }],
    ['array data', { timestamp: now, data: [] }],
    ['missing data', { timestamp: now }],
    ['a null rate', { timestamp: now, data: { 'good-model': { ...GOOD_CACHED, inputCostPerToken: null } } }],
    ['a string rate', { timestamp: now, data: { 'good-model': { ...GOOD_CACHED, outputCostPerToken: '1' } } }],
    ['a negative rate', { timestamp: now, data: { 'good-model': { ...GOOD_CACHED, cacheReadCostPerToken: -1 } } }],
    ['a missing rate', { timestamp: now, data: { 'good-model': { ...GOOD_CACHED, webSearchCostPerRequest: undefined } } }],
    ['a zero fast multiplier', { timestamp: now, data: { 'good-model': { ...GOOD_CACHED, fastMultiplier: 0 } } }],
    ['one bad entry among good ones', { timestamp: now, data: {
      'good-model': GOOD_CACHED, 'bad-model': { ...GOOD_CACHED, inputCostPerToken: 'x' },
    } }],
    ['a non-object entry', { timestamp: now, data: { 'good-model': 5 } }],
    ['a non-object file', [1, 2, 3]],
    ['truncated JSON', '{"timestamp":'],
  ])('refetches instead of trusting a cache with %s', async (_label, cached) => {
    await writeCache(cached)
    const fetchMock = stubLive({ 'live-model': GOOD_LIVE })
    await models.loadPricing()
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(models.getPricingMetadata()).toEqual({ source: 'live', fallback: false, reason: null })
    expect(models.getModelCosts('live-model')).not.toBeNull()
  })

  it('rejects a nonfinite cached rate written as raw JSON', async () => {
    await writeCache(`{"timestamp":${Date.now()},"data":{"good-model":${JSON.stringify(GOOD_CACHED)
      .replace('"inputCostPerToken":0.000002', '"inputCostPerToken":1e999')}}}`)
    const fetchMock = stubLive({ 'live-model': GOOD_LIVE })
    await models.loadPricing()
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(Number.isFinite(models.calculateCost('good-model', 1000, 1000, 0, 0, 0))).toBe(true)
  })
})
