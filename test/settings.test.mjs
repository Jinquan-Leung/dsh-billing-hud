import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadPlugin } from './harness.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = readFileSync(join(HERE, '..', 'client.js'), 'utf8')

const { internals, localStorage } = loadPlugin()
const {
  DICTIONARIES, DEFAULT_SETTINGS, SETTINGS_KEY, SETTINGS_KEY_V1,
  normalizeSettings, readSettings, writeSettings, resetSettings, settingsStore,
  PRICING_ERROR_CODES, STATUS_LABEL_KEYS, REFRESH_FLOOR_SECONDS, REFRESH_CEILING_SECONDS,
} = internals

test('normalizeSettings fills defaults and clamps every field', () => {
  assert.deepEqual(normalizeSettings(undefined), DEFAULT_SETTINGS)
  assert.deepEqual(normalizeSettings('nonsense'), DEFAULT_SETTINGS)
  assert.equal(normalizeSettings({ balanceRefreshSeconds: 1 }).balanceRefreshSeconds, REFRESH_FLOOR_SECONDS)
  assert.equal(normalizeSettings({ balanceRefreshSeconds: 99999 }).balanceRefreshSeconds, REFRESH_CEILING_SECONDS)
  assert.equal(normalizeSettings({ balanceRefreshSeconds: 'abc' }).balanceRefreshSeconds, 60)
  assert.equal(normalizeSettings({ balanceRefreshSeconds: 42.6 }).balanceRefreshSeconds, 43)
  assert.equal(normalizeSettings({ bandMode: 'bogus' }).bandMode, 'auto')
  assert.equal(normalizeSettings({ bandMode: 'peak' }).bandMode, 'peak')
  assert.equal(normalizeSettings({ currency: '  US$  ' }).currency, 'US$')
  assert.equal(normalizeSettings({ currency: '' }).currency, '¥')
  assert.equal(normalizeSettings({ currency: 'ABCDEFGH' }).currency, 'ABCD', 'the symbol is capped at 4 characters')
  assert.equal(normalizeSettings({ showCost: 'no' }).showCost, true, 'only an explicit false turns a switch off')
})

test('an invalid stored price table is dropped, a valid one is kept', () => {
  assert.equal(normalizeSettings({ pricing: [] }).pricing, null)
  assert.equal(normalizeSettings({ pricing: { models: { a: 1 } } }).pricing, null)
  const valid = { models: { 'deepseek-flash': { peak: { output: 9 } } } }
  assert.deepEqual(normalizeSettings({ pricing: valid }).pricing, valid)
})

test('the v1 settings key is migrated once into the v2 key', () => {
  const legacy = loadPlugin({
    storage: {
      [SETTINGS_KEY_V1]: JSON.stringify({ showBalance: false, currency: '$', balanceRefreshSeconds: 30 }),
    },
  })
  const settings = legacy.internals.readSettings()
  assert.equal(settings.showBalance, false)
  assert.equal(settings.currency, '$')
  assert.equal(settings.balanceRefreshSeconds, 30)
  const migrated = legacy.readStorage(legacy.internals.SETTINGS_KEY)
  assert.equal(migrated.showBalance, false)
  assert.notEqual(legacy.localStorage.getItem(legacy.internals.SETTINGS_KEY_V1), null, 'the old key is retained for a downgrade')
})

test('a write persists, notifies once, and a no-op write stays silent', () => {
  let notifications = 0
  const unsubscribe = settingsStore.subscribe(() => {
    notifications += 1
  })
  writeSettings({ showCost: true })
  assert.equal(notifications, 0, 'the value already matched')
  writeSettings({ showCost: false })
  assert.equal(notifications, 1)
  assert.equal(settingsStore.getSnapshot().showCost, false)
  assert.equal(JSON.parse(localStorage.getItem(SETTINGS_KEY)).showCost, false)
  writeSettings({ balanceRefreshSeconds: 2 })
  assert.equal(settingsStore.getSnapshot().balanceRefreshSeconds, REFRESH_FLOOR_SECONDS)
  unsubscribe()
})

test('resetSettings restores every default and clears the price table', () => {
  writeSettings({ pricing: { models: { 'deepseek-flash': { peak: { output: 9 } } } }, bandMode: 'peak' })
  assert.notEqual(settingsStore.getSnapshot().pricing, null)
  resetSettings()
  assert.deepEqual(settingsStore.getSnapshot(), normalizeSettings(undefined))
  assert.equal(readSettings().bandMode, 'auto')
})

test('both locales carry the same, non-empty dictionary', () => {
  const zh = Object.keys(DICTIONARIES.zh).sort()
  const en = Object.keys(DICTIONARIES.en).sort()
  assert.deepEqual(zh, en, 'a key missing from one language would render as a raw key')
  for (const language of ['zh', 'en']) {
    for (const [key, value] of Object.entries(DICTIONARIES[language])) {
      assert.equal(typeof value, 'string', key + ' must be a string')
      assert.notEqual(value.trim(), '', key + ' must not be empty')
    }
  }
  assert.deepEqual(Object.keys(DICTIONARIES).sort(), ['en', 'zh'])
})

test('every key the components ask for exists in the dictionary', () => {
  const used = new Set()
  for (const match of SOURCE.matchAll(/(?:tr|translate)\(\s*'([A-Za-z][\w.]*)'/g)) {
    // A key that ends with a dot is a prefix composed with a code; the next
    // test covers every code it can carry.
    if (!match[1].endsWith('.')) used.add(match[1])
  }
  assert.ok(used.size > 40, 'the scan should find the component copy')
  for (const key of used) {
    assert.ok(DICTIONARIES.en[key] !== undefined, 'missing English copy for ' + key)
    assert.ok(DICTIONARIES.zh[key] !== undefined, 'missing Chinese copy for ' + key)
  }
})

test('dynamically composed keys resolve for every code they can carry', () => {
  for (const code of PRICING_ERROR_CODES) {
    assert.ok(DICTIONARIES.en['settings.pricing.error.' + code] !== undefined, 'missing English copy for ' + code)
    assert.ok(DICTIONARIES.zh['settings.pricing.error.' + code] !== undefined, 'missing Chinese copy for ' + code)
  }
  for (const key of Object.values(STATUS_LABEL_KEYS)) {
    assert.ok(DICTIONARIES.en[key] !== undefined, 'missing English copy for ' + key)
    assert.ok(DICTIONARIES.zh[key] !== undefined, 'missing Chinese copy for ' + key)
  }
})

test('the manifest and the bundle agree on the version', () => {
  const manifest = JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8'))
  assert.equal(manifest.version, internals.VERSION)
  assert.equal(manifest.dsh.client.platform, 'web')
})