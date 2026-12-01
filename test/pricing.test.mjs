import assert from 'node:assert/strict'
import test from 'node:test'
import { loadPlugin } from './harness.mjs'

const { internals } = loadPlugin()
const {
  BUILTIN_PRICING, mergePricing, mergeRates, validatePricingOverride, priceFor, priceUsage, pricingOf,
} = internals

test('a sparse override keeps the rates it does not mention', () => {
  const merged = mergePricing(BUILTIN_PRICING, {
    models: { 'deepseek-flash': { peak: { output: 9 } } },
  })
  assert.equal(merged.models['deepseek-flash'].peak.output, 9)
  assert.equal(merged.models['deepseek-flash'].peak.cacheMiss, 2)
  assert.equal(merged.models['deepseek-flash'].peak.cacheRead, 0.04)
  // The off-peak column is untouched, and so is every other model.
  assert.equal(merged.models['deepseek-flash'].offPeak.output, 4)
  assert.equal(merged.models['deepseek-v4-pro'].peak.output, 27)
  // The built-in table itself must stay frozen and unchanged.
  assert.equal(BUILTIN_PRICING.models['deepseek-flash'].peak.output, 8)
})

test('an override may add a model and an alias without dropping the defaults', () => {
  const merged = mergePricing(BUILTIN_PRICING, {
    models: { 'my-model': { peak: { cacheMiss: 1, output: 2 } } },
    aliases: { 'my-alias': 'my-model' },
  })
  assert.equal(merged.models['my-model'].peak.output, 2)
  assert.equal(merged.models['my-model'].peak.cacheRead, 0, 'an added model starts from zero, not from another model')
  assert.equal(merged.aliases['my-alias'], 'my-model')
  assert.equal(merged.aliases['deepseek-v4-flash'], 'deepseek-flash')
})

test('mergeRates ignores negative and non-numeric input', () => {
  assert.deepEqual(mergeRates({ cacheRead: 1, cacheMiss: 2, output: 3 }, { output: -1, cacheMiss: 'x' }), {
    cacheRead: 1, cacheMiss: 2, output: 3,
  })
})

test('validatePricingOverride names the offending path', () => {
  assert.equal(validatePricingOverride({}).ok, true)
  assert.equal(validatePricingOverride(null).code, 'notObject')
  assert.equal(validatePricingOverride([]).code, 'notObject')
  assert.equal(validatePricingOverride({ models: [] }).code, 'models')
  assert.equal(validatePricingOverride({ models: { a: 1 } }).code, 'model')
  assert.deepEqual(validatePricingOverride({ models: { a: { peak: { output: 'x' } } } }), {
    ok: false, code: 'rate', path: 'models.a.peak.output',
  })
  assert.equal(validatePricingOverride({ models: { a: { peak: { output: -1 } } } }).code, 'rate')
  assert.equal(validatePricingOverride({ models: { a: { peak: {}, extra: 1 } } }).code, 'model')
  assert.equal(validatePricingOverride({ aliases: [] }).code, 'aliases')
  assert.equal(validatePricingOverride({ aliases: { a: 1 } }).code, 'alias')
  assert.equal(validatePricingOverride({ fallback: '' }).code, 'fallback')
  assert.equal(validatePricingOverride({ unitTokens: 0 }).code, 'unitTokens')
  return true
})

test('an exact provider/model key wins, then the bare id, then an alias, then the fallback', () => {
  const pricing = mergePricing(BUILTIN_PRICING, {
    models: { 'deepseek-flash': { peak: { output: 1 } } },
  })
  assert.equal(priceFor(pricing, 'deepseek-flash', 'deepseek').key, 'deepseek-flash')
  assert.equal(priceFor(pricing, 'deepseek-v4.1-flash', undefined).key, 'deepseek-flash')
  assert.equal(priceFor(pricing, 'unknown-model', undefined).key, 'deepseek-flash', 'the fallback model answers')
  const scoped = mergePricing(BUILTIN_PRICING, { models: { 'deepseek/deepseek-flash': { peak: { output: 5 } } } })
  assert.equal(priceFor(scoped, 'deepseek-flash', 'deepseek').key, 'deepseek/deepseek-flash')
})

test('priceUsage bills cache writes as cache misses and totals every bucket', () => {
  const usage = {
    cacheReadTokens: 1000000,
    uncachedInputTokens: 500000,
    cacheWriteTokens: 500000,
    outputTokens: 1000000,
  }
  const priced = priceUsage(usage, 'deepseek-flash', undefined, 'peak', BUILTIN_PRICING)
  assert.equal(priced.cacheRead, 1000000)
  assert.equal(priced.cacheMiss, 1000000)
  assert.equal(priced.cacheWrite, 500000)
  assert.equal(priced.total, 3000000)
  // 1M × 0.04 + 1M × 2 + 1M × 8
  assert.equal(priced.cost, 10.04)
  assert.equal(priced.model, 'deepseek-flash')
  assert.equal(priced.band, 'peak')
})

test('priceUsage uses the off-peak column when asked', () => {
  const usage = { uncachedInputTokens: 1000000, outputTokens: 1000000 }
  const offPeak = priceUsage(usage, 'deepseek-v4-pro', undefined, 'offPeak', BUILTIN_PRICING)
  assert.equal(offPeak.cost, 4.5 + 13.5)
  const peak = priceUsage(usage, 'deepseek-v4-pro', undefined, 'peak', BUILTIN_PRICING)
  assert.equal(peak.cost, 9 + 27)
})

test('priceUsage tolerates missing buckets and an unknown unit', () => {
  const priced = priceUsage({}, 'deepseek-flash', undefined, 'peak', BUILTIN_PRICING)
  assert.equal(priced.cost, 0)
  assert.equal(priced.total, 0)
  assert.ok(Number.isFinite(priced.cost))
  const zeroUnit = priceUsage(
    { outputTokens: 1000000 },
    'deepseek-flash',
    undefined,
    'peak',
    mergePricing(BUILTIN_PRICING, { unitTokens: 0 }),
  )
  assert.equal(zeroUnit.cost, 8, 'a broken unit falls back to one million tokens')
})

test('pricingOf caches one merged table per settings snapshot', () => {
  const settings = { pricing: { models: { 'deepseek-flash': { peak: { output: 9 } } } } }
  const first = pricingOf(settings)
  assert.equal(pricingOf(settings), first, 'the same snapshot reuses the merged table')
  const other = pricingOf({ pricing: null })
  assert.equal(other, internals.BASE_PRICING)
  assert.notEqual(first, other)
})