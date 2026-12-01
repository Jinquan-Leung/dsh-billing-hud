/**
 * dsh-billing-hud — client half (browser bundle).
 *
 * One client module that contributes four things to the DeepSeek Harness Web GUI:
 *
 *   1. the `priceBand` service — the shared Chinese statutory-holiday calendar
 *      behind DeepSeek's peak / off-peak token pricing;
 *   2. the composer cost readout (`conversation.composer.dock`, id `cost`);
 *   3. the sidebar balance row (`sidebar.footer.action`, id `account-balance`);
 *   4. the settings page (`settings.plugins.tab`, id `billing-hud`) that
 *      configures all of the above for the current browser.
 *
 * ── Architecture ────────────────────────────────────────────────────────────
 *
 * The browser module system loads exactly one file per package (a synchronous
 * `require` of another relative file is not part of the contract), so this file
 * is organised as ordered layers instead of separate modules. Layers only call
 * downward; nothing below the UI layer touches React, and nothing above the
 * service layer touches the account remote.
 *
 *   §1  runtime constants and invariants
 *   §2  primitives        — plain-value guards, storage access, log
 *   §3  time              — Asia/Shanghai wall clock, peak windows, boundaries
 *   §4  holidays          — built-in 2026 table, mirror parsing, cache
 *   §5  pricing           — built-in rates, deep-merged overrides, estimation
 *   §6  money             — cost and wallet formatting
 *   §7  settings store    — versioned persistence, migration, observers
 *   §8  tiny stores       — the observable primitive shared by every readout
 *   §9  PriceBandService  — the one calendar every consumer reuses
 *   §10 UI kit            — icons, error boundary, form controls, theme styles
 *   §11 readouts          — CostReadout and AccountBalance
 *   §12 settings page     — BillingHudSettings and its diagnostics
 *   §13 account reader    — interval, visibility, backoff, disposal
 *   §14 plugin            — service, registrations, lifecycle
 *
 * ── Invariants ──────────────────────────────────────────────────────────────
 *
 * - No credential is read, stored, or transmitted. The balance row displays what
 *   the local session already exposes through `ctx.remote.account`, and turning
 *   the row off stops every account request.
 * - Settings are per browser (`localStorage`), never written to the DSH config,
 *   never synced, and never shared between machines.
 * - Every timer, listener, interval, and RPC belongs to a plugin effect, so
 *   unloading the bundle (or reloading it through HMR) releases all of them.
 * - A readout never throws into the host tree: each one is wrapped in an error
 *   boundary that renders nothing and logs once.
 * - The band shown anywhere is the band the estimator used: one implementation
 *   (`bandAt`) serves the service, the fallback, the ticker, and both readouts.
 *
 * ── Advanced runtime overrides (development only) ───────────────────────────
 *
 * Precedence is settings > window override > built-in default.
 *
 *   window.__DSH_PRICE_BAND__        { holidays?: ['YYYY-MM-DD'], band?: 'peak' | 'offPeak' }
 *   window.__DSH_TOKEN_COST__        sparse price-table override, same shape as the setting
 *   window.__DSH_HOLIDAYS_OFFLINE__  true disables the yearly holiday fetch
 *   window.__DSH_BILLING_HUD_DEBUG__ true logs calendar and wallet transitions
 *
 * Read-only diagnostics are published on `window.__DSH_BILLING_HUD__` and, as
 * before, on `window.__DSH_HOLIDAY_TABLE__`.
 */
window.__ModuleLoader__.load({
  id: 'dsh-billing-hud',
  factory(require) {
    const React = require('react')
    const { Service } = require('@deepseek-ai/cordis')
    const h = React.createElement

    // ── §1 runtime constants and invariants ─────────────────────────────────
    const NS = 'dsh-billing-hud'
    const VERSION = '1.2.0'

    /** localStorage keys. `SETTINGS_KEY_V1` is read once for migration only. */
    const SETTINGS_KEY = 'dsh.billing-hud.settings.v2'
    const SETTINGS_KEY_V1 = 'dsh.billing-hud.settings.v1'
    const HOLIDAY_CACHE_KEY = 'dsh.holiday-calendar.v2'
    const HOLIDAY_OFFLINE_KEY = HOLIDAY_CACHE_KEY + '.offline'

    const MINUTE_MS = 60000
    const HOUR_MS = 3600000
    const DAY_MS = 86400000
    /** China has observed UTC+8 without daylight saving since 1991. */
    const BEIJING_OFFSET_MS = 8 * HOUR_MS
    const PEAK_TIME_ZONE = 'Asia/Shanghai'

    /** DeepSeek peak windows, minutes from Beijing midnight: 09:00–12:00, 14:00–18:00. */
    const PEAK_WINDOWS = Object.freeze([[540, 720], [840, 1080]])
    /** Every instant a band can change, ascending. */
    const PEAK_EDGES = Object.freeze([540, 720, 840, 1080])

    // ── §2 primitives ───────────────────────────────────────────────────────
    const consoleObject = typeof console === 'object' && console !== null ? console : null

    function isPlainObject(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    }

    function isDebugEnabled() {
      return typeof window !== 'undefined' && window.__DSH_BILLING_HUD_DEBUG__ === true
    }

    /** Transition log for support: silent unless the debug flag is on. */
    function debugLog(message, detail) {
      if (!isDebugEnabled() || consoleObject === null) return
      if (detail === undefined) consoleObject.debug('[billing-hud] ' + message)
      else consoleObject.debug('[billing-hud] ' + message, detail)
    }

    /** Non-fatal problem: always reported, never thrown into a render. */
    function warn(message, error) {
      if (consoleObject === null) return
      consoleObject.warn('[billing-hud] ' + message, error)
    }

    function toFiniteNumber(value, fallback) {
      const number = Number(value)
      return Number.isFinite(number) ? number : fallback
    }

    function clamp(value, min, max) {
      return Math.min(Math.max(value, min), max)
    }

    function tokens(value) {
      const number = Number(value)
      return Number.isFinite(number) && number > 0 ? number : 0
    }

    /** Read one localStorage key without letting private mode or quota throw. */
    function storageRead(key) {
      try {
        if (typeof window === 'undefined' || window.localStorage === undefined) return null
        const raw = window.localStorage.getItem(key)
        return typeof raw === 'string' && raw !== '' ? raw : null
      } catch {
        return null
      }
    }

    function storageWrite(key, value) {
      try {
        if (typeof window === 'undefined' || window.localStorage === undefined) return false
        window.localStorage.setItem(key, value)
        return true
      } catch {
        /* private mode or quota: the in-memory value still applies for this page */
        return false
      }
    }

    function storageRemove(key) {
      try {
        if (typeof window === 'undefined' || window.localStorage === undefined) return
        window.localStorage.removeItem(key)
      } catch {
        /* nothing to remove when storage is unavailable */
      }
    }

    /** `localStorage` JSON with the parse guarded; `null` means absent or unusable. */
    function storageReadJson(key) {
      const raw = storageRead(key)
      if (raw === null) return null
      try {
        const parsed = JSON.parse(raw)
        return parsed === null || typeof parsed !== 'object' ? null : parsed
      } catch {
        return null
      }
    }

    /** Number formatters are not cheap to construct; one per locale is plenty. */
    const numberFormats = new Map()

    function numberFormat(locale, options) {
      const key = locale + '|' + JSON.stringify(options)
      const cached = numberFormats.get(key)
      if (cached !== undefined) return cached
      let formatter
      try {
        formatter = new Intl.NumberFormat(locale, options)
      } catch {
        formatter = new Intl.NumberFormat('en-US', options)
      }
      numberFormats.set(key, formatter)
      return formatter
    }

    // ── §3 time ─────────────────────────────────────────────────────────────
    // Peak pricing is defined on the Beijing wall clock, so every decision here
    // is made in that zone and never in the machine's local zone. Because China
    // has a single fixed offset, UTC arithmetic is exact and much cheaper than
    // formatting an instant on every render.
    function pad2(value) {
      return value < 10 ? '0' + value : String(value)
    }

    /**
     * Beijing wall clock for one instant.
     * @param now - Date or epoch milliseconds.
     * @returns local date (`YYYY-MM-DD`), weekday (0 = Sunday), and minute of day;
     *   `minuteOfDay` is NaN for an unreadable instant.
     */
    function beijingClock(now) {
      const ms = now instanceof Date ? now.getTime() : Number(now)
      const beijing = new Date(ms + BEIJING_OFFSET_MS)
      if (!Number.isFinite(beijing.getTime())) {
        return { date: '', weekday: -1, hour: NaN, minuteOfDay: NaN }
      }
      return {
        date: beijing.getUTCFullYear() + '-' + pad2(beijing.getUTCMonth() + 1) + '-' + pad2(beijing.getUTCDate()),
        // getUTCDay() on the shifted instant is the Beijing weekday.
        weekday: beijing.getUTCDay(),
        hour: beijing.getUTCHours(),
        minuteOfDay: beijing.getUTCHours() * 60 + beijing.getUTCMinutes(),
      }
    }

    function isWeekend(weekday) {
      return weekday === 0 || weekday === 6
    }

    /**
     * Classify one instant.
     * @param dates - the holiday date set (anything with `has`); may be null.
     * @param now - Date or epoch milliseconds.
     * @returns `'peak'` inside a weekday peak window, otherwise `'offPeak'`
     *   (weekends, Chinese statutory holidays, and the remaining hours).
     */
    function bandAt(dates, now) {
      const clock = beijingClock(now === undefined ? Date.now() : now)
      if (!Number.isFinite(clock.minuteOfDay)) return 'offPeak'
      if (isWeekend(clock.weekday)) return 'offPeak'
      if (dates !== null && dates !== undefined && typeof dates.has === 'function' && dates.has(clock.date)) {
        return 'offPeak'
      }
      for (const window of PEAK_WINDOWS) {
        if (clock.minuteOfDay >= window[0] && clock.minuteOfDay < window[1]) return 'peak'
      }
      return 'offPeak'
    }

    function startOfBeijingDay(ms) {
      return Math.floor((ms + BEIJING_OFFSET_MS) / DAY_MS) * DAY_MS - BEIJING_OFFSET_MS
    }

    /**
     * Milliseconds until the next instant the band can change, so the HUD flips
     * exactly at 09:00 / 12:00 / 14:00 / 18:00 and at each holiday boundary
     * instead of drifting by a polling interval.
     * @param now - Date or epoch milliseconds.
     * @param isOffDay - predicate for `YYYY-MM-DD` statutory holidays.
     */
    function msUntilBandChange(now, isOffDay) {
      const ms = now instanceof Date ? now.getTime() : Number(now)
      if (!Number.isFinite(ms)) return MINUTE_MS
      const clock = beijingClock(ms)
      const dayStart = startOfBeijingDay(ms)
      const offToday = isWeekend(clock.weekday)
        || (typeof isOffDay === 'function' && isOffDay(clock.date) === true)
      if (!offToday) {
        for (const edge of PEAK_EDGES) {
          const at = dayStart + edge * MINUTE_MS
          if (at > ms) return at - ms
        }
      }
      // Nothing left today: the next working day opens at 09:00. The loop is
      // bounded (three weeks) so a corrupt calendar cannot spin here.
      let at = dayStart + DAY_MS + PEAK_EDGES[0] * MINUTE_MS
      for (let day = 0; day < 21; day++) {
        const candidate = beijingClock(at)
        if (!isWeekend(candidate.weekday)
          && !(typeof isOffDay === 'function' && isOffDay(candidate.date) === true)) {
          return at - ms
        }
        at += DAY_MS
      }
      return DAY_MS
    }

    // ── §4 holidays ─────────────────────────────────────────────────────────
    // Offline fallback: the official 2026 ranges. Only a holiday that lands on a
    // weekday changes the answer, but every full span is listed so the table
    // reads like the notice.
    // Source: 国办发明电〔2025〕7号《国务院办公厅关于2026年部分节假日安排的通知》.
    const HOLIDAY_SPANS = Object.freeze([
      ['2026-01-01', '2026-01-03'], // 元旦
      ['2026-02-15', '2026-02-23'], // 春节
      ['2026-04-04', '2026-04-06'], // 清明
      ['2026-05-01', '2026-05-05'], // 劳动节
      ['2026-06-19', '2026-06-21'], // 端午
      ['2026-09-25', '2026-09-27'], // 中秋
      ['2026-10-01', '2026-10-07'], // 国庆
    ])

    // Mirrors: jsDelivr first (reachable from mainland China), then GitHub raw.
    // Both serve github.com/NateScarlet/holiday-cn, generated from the 国务院
    // 办公厅 notice; CORS is open and `days[].isOffDay` marks each date.
    const HOLIDAY_SOURCES = Object.freeze([
      'https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/',
      'https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/',
    ])
    const HOLIDAY_CACHE_TTL_MS = DAY_MS
    const HOLIDAY_TICK_MS = 12 * HOUR_MS
    const HOLIDAY_TIMEOUT_MS = 6000
    const MAX_OFF_DAYS_PER_YEAR = 60
    const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

    function isDateKey(value) {
      if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false
      // The pattern alone admits 2026-13-40; require a real calendar date.
      const time = Date.parse(value + 'T00:00:00Z')
      return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
    }

    /** Expand inclusive `YYYY-MM-DD` spans into a date set. */
    function expandSpans(spans) {
      const dates = new Set()
      for (const span of spans === undefined ? [] : spans) {
        if (!Array.isArray(span)) continue
        const start = Date.parse(String(span[0]) + 'T00:00:00Z')
        const end = Date.parse(String(span[1]) + 'T00:00:00Z')
        if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue
        for (let at = start; at <= end; at += DAY_MS) {
          dates.add(new Date(at).toISOString().slice(0, 10))
        }
      }
      return dates
    }

    /**
     * Read the off-days of one year out of a holiday-cn document.
     * @returns deduplicated dates, or null when the document is not usable for
     *   that year (wrong shape, no entries yet, or implausibly many entries).
     */
    function parseHolidayDays(year, body) {
      if (!isPlainObject(body) || !Array.isArray(body.days)) return null
      const prefix = String(year) + '-'
      const dates = []
      for (const day of body.days) {
        if (!isPlainObject(day) || day.isOffDay !== true) continue
        const date = day.date
        if (!isDateKey(date) || !date.startsWith(prefix)) continue
        if (!dates.includes(date)) dates.push(date)
        if (dates.length > MAX_OFF_DAYS_PER_YEAR) return null
      }
      return dates.length > 0 ? dates : null
    }

    function sortedYears(dates) {
      const years = new Set()
      for (const date of dates) years.add(date.slice(0, 4))
      return Array.from(years).sort()
    }

    function isFetchDisabled() {
      if (typeof window === 'undefined') return true
      if (window.__DSH_HOLIDAYS_OFFLINE__ === true) return true
      return storageRead(HOLIDAY_OFFLINE_KEY) === '1'
    }

    async function fetchOffDaysFrom(base, year) {
      const controller = typeof AbortController === 'function' ? new AbortController() : undefined
      const timer = setTimeout(() => {
        if (controller !== undefined) controller.abort()
      }, HOLIDAY_TIMEOUT_MS)
      try {
        const response = await fetch(base + year + '.json', Object.assign(
          { cache: 'no-store', credentials: 'omit' },
          controller === undefined ? {} : { signal: controller.signal },
        ))
        if (!response.ok) return null
        return parseHolidayDays(year, await response.json())
      } catch {
        return null
      } finally {
        clearTimeout(timer)
      }
    }

    /** Fetch one year from the first mirror that answers with usable data. */
    async function fetchOffDays(year) {
      for (const base of HOLIDAY_SOURCES) {
        const dates = await fetchOffDaysFrom(base, year)
        if (dates !== null) return dates
      }
      return null
    }

    function readHolidayCache() {
      const parsed = storageReadJson(HOLIDAY_CACHE_KEY)
      if (parsed === null) return null
      if (!Number.isFinite(parsed.fetchedAt)) return null
      if (!isPlainObject(parsed.years)) return null
      return parsed
    }

    function writeHolidayCache(value) {
      storageWrite(HOLIDAY_CACHE_KEY, JSON.stringify(value))
    }

    /** The deployment's band override: `window.__DSH_PRICE_BAND__`. */
    function readBandOverrides() {
      if (typeof window === 'undefined') return {}
      const value = window.__DSH_PRICE_BAND__
      return isPlainObject(value) ? value : {}
    }

    // ── §5 pricing ──────────────────────────────────────────────────────────
    // ¥ per 1,000,000 tokens. DeepSeek publishes a peak and an off-peak column;
    // off-peak is exactly half of peak, so both are spelled out here rather than
    // derived (a user override must never inherit an accidental halving rule).
    // Cache-write tokens are billed at the cache-miss input rate, which is how
    // DeepSeek prices writing the cache.
    const BUILTIN_PRICING = deepFreeze({
      currency: '¥',
      unitTokens: 1000000,
      fallback: 'deepseek-flash',
      models: {
        'deepseek-flash': {
          peak: { cacheRead: 0.04, cacheMiss: 2, output: 8 },
          offPeak: { cacheRead: 0.02, cacheMiss: 1, output: 4 },
        },
        'deepseek-v4-pro': {
          peak: { cacheRead: 0.3, cacheMiss: 9, output: 27 },
          offPeak: { cacheRead: 0.15, cacheMiss: 4.5, output: 13.5 },
        },
      },
      // Legacy ids the provider still routes to a priced model.
      aliases: {
        'deepseek-v4-flash': 'deepseek-flash',
        'deepseek-v4-flash-vision-exp': 'deepseek-flash',
        'deepseek-v4.1-flash': 'deepseek-flash',
        'deepseek-v4.1-flash-1017': 'deepseek-flash',
        'deepseek-v4-pro-0813': 'deepseek-v4-pro',
      },
    })

    function deepFreeze(value) {
      if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
      for (const key of Object.keys(value)) deepFreeze(value[key])
      return Object.freeze(value)
    }

    const RATE_KEYS = Object.freeze(['cacheRead', 'cacheMiss', 'output'])

    /**
     * Merge one band's rates. Field-by-field, because the documented override
     * form is sparse: `{ peak: { output: 9 } }` must keep the other two rates.
     */
    function mergeRates(base, override) {
      const merged = {}
      for (const key of RATE_KEYS) {
        const candidate = isPlainObject(override) ? Number(override[key]) : NaN
        merged[key] = Number.isFinite(candidate) && candidate >= 0
          ? candidate
          : Number(base[key]) || 0
      }
      return merged
    }

    /** Sparse overlay of one price table onto another; never mutates either. */
    function mergePricing(base, override) {
      if (!isPlainObject(override)) return base
      const merged = {
        currency: typeof override.currency === 'string' && override.currency !== '' ? override.currency : base.currency,
        unitTokens: Number(override.unitTokens) > 0 ? Number(override.unitTokens) : base.unitTokens,
        fallback: typeof override.fallback === 'string' && override.fallback !== '' ? override.fallback : base.fallback,
        models: {},
        aliases: Object.assign({}, base.aliases, isPlainObject(override.aliases) ? override.aliases : undefined),
      }
      for (const key of Object.keys(base.models)) merged.models[key] = base.models[key]
      if (isPlainObject(override.models)) {
        for (const key of Object.keys(override.models)) {
          const patch = override.models[key]
          if (!isPlainObject(patch)) continue
          const previous = base.models[key]
          merged.models[key] = {
            peak: mergeRates(previous === undefined ? {} : previous.peak, patch.peak),
            offPeak: mergeRates(previous === undefined ? {} : previous.offPeak, patch.offPeak),
          }
        }
      }
      return merged
    }

    const PRICING_ERROR_CODES = Object.freeze([
      'notObject', 'models', 'model', 'band', 'rate', 'aliases', 'alias', 'fallback', 'unitTokens',
    ])

    /**
     * Validate a user-supplied price-table override before it is persisted.
     * Unknown top-level keys are ignored on purpose (forward compatibility);
     * known keys must be well formed so a typo cannot silently change a price.
     * @returns `{ ok: true, value }` or `{ ok: false, code, path }`.
     */
    function validatePricingOverride(value) {
      if (!isPlainObject(value)) return { ok: false, code: 'notObject', path: '' }
      if (value.models !== undefined) {
        if (!isPlainObject(value.models)) return { ok: false, code: 'models', path: 'models' }
        for (const model of Object.keys(value.models)) {
          const entry = value.models[model]
          if (!isPlainObject(entry)) return { ok: false, code: 'model', path: 'models.' + model }
          for (const band of ['peak', 'offPeak']) {
            const rates = entry[band]
            if (rates === undefined) continue
            if (!isPlainObject(rates)) return { ok: false, code: 'band', path: 'models.' + model + '.' + band }
            for (const key of RATE_KEYS) {
              if (rates[key] === undefined) continue
              const rate = Number(rates[key])
              if (!Number.isFinite(rate) || rate < 0) {
                return { ok: false, code: 'rate', path: 'models.' + model + '.' + band + '.' + key }
              }
            }
            for (const key of Object.keys(rates)) {
              if (RATE_KEYS.includes(key)) continue
              return { ok: false, code: 'rate', path: 'models.' + model + '.' + band + '.' + key }
            }
          }
          for (const key of Object.keys(entry)) {
            if (key === 'peak' || key === 'offPeak') continue
            return { ok: false, code: 'model', path: 'models.' + model + '.' + key }
          }
        }
      }
      if (value.aliases !== undefined) {
        if (!isPlainObject(value.aliases)) return { ok: false, code: 'aliases', path: 'aliases' }
        for (const alias of Object.keys(value.aliases)) {
          if (typeof value.aliases[alias] !== 'string' || value.aliases[alias] === '') {
            return { ok: false, code: 'alias', path: 'aliases.' + alias }
          }
        }
      }
      if (value.fallback !== undefined && (typeof value.fallback !== 'string' || value.fallback === '')) {
        return { ok: false, code: 'fallback', path: 'fallback' }
      }
      if (value.unitTokens !== undefined && !(Number(value.unitTokens) > 0)) {
        return { ok: false, code: 'unitTokens', path: 'unitTokens' }
      }
      return { ok: true, value }
    }

    /** Built-in table plus the legacy dev override (`window.__DSH_TOKEN_COST__`). */
    const BASE_PRICING = mergePricing(
      BUILTIN_PRICING,
      typeof window === 'undefined' ? undefined : window.__DSH_TOKEN_COST__,
    )

    /** Merge results keyed by settings snapshot: one table per settings write. */
    const pricingCache = new WeakMap()

    /** The table one render uses: built-in/dev table, then the settings override. */
    function pricingOf(settings) {
      const override = settings === null || settings === undefined ? null : settings.pricing
      if (override === null || override === undefined) return BASE_PRICING
      if (settings !== null && settings !== undefined && typeof settings === 'object') {
        const cached = pricingCache.get(settings)
        if (cached !== undefined) return cached
        const merged = mergePricing(BASE_PRICING, override)
        pricingCache.set(settings, merged)
        return merged
      }
      return mergePricing(BASE_PRICING, override)
    }

    /**
     * Resolve the priced entry for one routed model. An exact `provider/model`
     * key wins over a bare model id, which wins over an alias, which falls back
     * to the table's `fallback` model.
     */
    function priceFor(pricing, model, provider) {
      const models = pricing.models
      const aliases = pricing.aliases || {}
      if (typeof model === 'string' && model !== '') {
        if (typeof provider === 'string' && provider !== '') {
          const scoped = models[provider + '/' + model]
          if (scoped !== undefined) return { key: provider + '/' + model, entry: scoped }
        }
        const direct = models[model]
        if (direct !== undefined) return { key: model, entry: direct }
        const alias = aliases[model]
        if (typeof alias === 'string' && models[alias] !== undefined) return { key: alias, entry: models[alias] }
      }
      const fallback = models[pricing.fallback]
      if (fallback === undefined) return null
      return { key: pricing.fallback, entry: fallback }
    }

    /**
     * Split one session's token buckets against one band's unit prices.
     * @returns the total, the per-bucket breakdown, and the resolved model key,
     *   or null when the table cannot price this model.
     */
    function priceUsage(usage, model, provider, band, pricing) {
      const resolved = priceFor(pricing, model, provider)
      if (resolved === null) return null
      const rates = resolved.entry[band === 'peak' ? 'peak' : 'offPeak']
      if (!isPlainObject(rates)) return null
      const cacheRead = tokens(usage.cacheReadTokens)
      const cacheWrite = tokens(usage.cacheWriteTokens)
      const cacheMiss = tokens(usage.uncachedInputTokens) + cacheWrite
      const output = tokens(usage.outputTokens)
      const unit = Number(pricing.unitTokens) > 0 ? Number(pricing.unitTokens) : BUILTIN_PRICING.unitTokens
      const cost = (cacheRead * Number(rates.cacheRead || 0)
        + cacheMiss * Number(rates.cacheMiss || 0)
        + output * Number(rates.output || 0)) / unit
      return {
        total: cacheRead + cacheMiss + output,
        cost,
        band: band === 'peak' ? 'peak' : 'offPeak',
        rates,
        cacheRead,
        cacheWrite,
        cacheMiss,
        output,
        model: resolved.key,
      }
    }

    // ── §6 money ────────────────────────────────────────────────────────────
    // Two different jobs: the cost readout needs a compact, sub-cent-aware
    // estimate; the wallet row mirrors Platform Web's rules (two decimals with
    // digit grouping, positive amounts truncated to cents, sub-cent as "<¥0.01").
    const WALLET_SYMBOLS = Object.freeze({ CNY: '¥', USD: '$' })

    function formatCost(value, currency, locale) {
      const symbol = typeof currency === 'string' && currency !== '' ? currency : BUILTIN_PRICING.currency
      const amount = Number(value)
      if (!Number.isFinite(amount) || amount <= 0) return symbol + '0.00'
      if (amount < 0.01) return symbol + amount.toFixed(4)
      if (amount < 1) return symbol + amount.toFixed(3)
      return symbol + numberFormat(locale || 'en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(amount)
    }

    function symbolOf(currency) {
      return WALLET_SYMBOLS[currency] !== undefined ? WALLET_SYMBOLS[currency] : String(currency) + ' '
    }

    /** `1234.5` -> `1,234.50`; the caller supplies the sign and symbol. */
    function groupedDecimal(value, locale) {
      return numberFormat(locale || 'en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(value)
    }

    function formatAmount(amount, symbol, locale) {
      const value = Number(amount)
      if (!Number.isFinite(value)) return null
      if (value === 0) return symbol + '0.00'
      if (value < 0) {
        return '-' + symbol + (value > -0.01 ? '0.01' : groupedDecimal(Math.abs(value), locale))
      }
      if (value < 0.01) return '<' + symbol + '0.01'
      // Platform Web truncates positive amounts to cents rather than rounding.
      const truncated = Math.floor(value * 100) / 100
      return symbol + groupedDecimal(truncated, locale)
    }

    function positiveWallets(wallets) {
      if (!Array.isArray(wallets)) return []
      return wallets.filter((wallet) => Number(wallet.balance) > 0)
    }

    function joinWallets(wallets, locale) {
      const parts = []
      for (const wallet of wallets === undefined || wallets === null ? [] : wallets) {
        const text = formatAmount(wallet.balance, symbolOf(wallet.currency), locale)
        if (text !== null) parts.push(text)
      }
      return parts.join(' ')
    }

    /** Sum wallets per currency; server decimal strings stay strings and float noise is removed. */
    function sumWallets(wallets) {
      const totals = new Map()
      for (const wallet of wallets === undefined || wallets === null ? [] : wallets) {
        const value = Number(wallet.balance)
        if (!Number.isFinite(value)) continue
        const key = String(wallet.currency)
        // Accumulate in millionths so 10.10 + 0.20 is 10.3, not 10.299999…
        totals.set(key, (totals.get(key) || 0) + Math.round(value * 1e6))
      }
      return Array.from(totals, ([currency, scaled]) => ({ currency, balance: String(scaled / 1e6) }))
    }

    // ── §7 settings store ───────────────────────────────────────────────────
    // Per browser, versioned, with a working default for every field so the
    // plugin is useful before anyone opens the settings page.
    const DEFAULT_SETTINGS = Object.freeze({
      /** Render the composer cost readout. */
      showCost: true,
      /** Render the sidebar balance row. Off = no account request at all. */
      showBalance: true,
      /** Fetch the yearly statutory-holiday file; off = built-in table only. */
      fetchHolidays: true,
      /** 'auto' | 'peak' | 'offPeak' — pins the readout's band when set. */
      bandMode: 'auto',
      /** Currency symbol used by the cost readout. */
      currency: '¥',
      /** Balance polling interval; 15 s floor, 1 h ceiling. */
      balanceRefreshSeconds: 60,
      /** Sparse price-table override; null means the built-in table. */
      pricing: null,
    })

    const BAND_MODES = Object.freeze(['auto', 'peak', 'offPeak'])
    const REFRESH_FLOOR_SECONDS = 15
    const REFRESH_CEILING_SECONDS = 3600

    function normalizeSettings(value) {
      const source = isPlainObject(value) ? value : {}
      const merged = {
        showCost: source.showCost !== false,
        showBalance: source.showBalance !== false,
        fetchHolidays: source.fetchHolidays !== false,
        bandMode: BAND_MODES.includes(source.bandMode) ? source.bandMode : DEFAULT_SETTINGS.bandMode,
        currency: typeof source.currency === 'string' && source.currency.trim() !== ''
          ? source.currency.trim().slice(0, 4)
          : DEFAULT_SETTINGS.currency,
        balanceRefreshSeconds: clamp(
          Math.round(toFiniteNumber(source.balanceRefreshSeconds, DEFAULT_SETTINGS.balanceRefreshSeconds)),
          REFRESH_FLOOR_SECONDS,
          REFRESH_CEILING_SECONDS,
        ),
        pricing: null,
      }
      if (isPlainObject(source.pricing)) {
        const checked = validatePricingOverride(source.pricing)
        // A stored table that no longer validates is dropped rather than applied
        // half-way; the settings page explains why when it is reopened.
        merged.pricing = checked.ok ? checked.value : null
      }
      return merged
    }

    function readSettings() {
      const stored = storageReadJson(SETTINGS_KEY)
      if (stored !== null) return normalizeSettings(stored)
      // One-time migration from the v1 key; the old value is left in place so a
      // downgrade still finds its settings.
      const legacy = storageReadJson(SETTINGS_KEY_V1)
      if (legacy === null) return normalizeSettings(undefined)
      const migrated = normalizeSettings(legacy)
      storageWrite(SETTINGS_KEY, JSON.stringify(migrated))
      debugLog('settings migrated from v1')
      return migrated
    }

    const settingsStore = createStore(readSettings())

    /** Whether the last write reached localStorage; the settings page surfaces failures. */
    let lastPersistOk = true

    /** Merge a patch, persist it, and notify once. No-op writes do not notify. */
    function writeSettings(patch) {
      const previous = settingsStore.getSnapshot()
      const next = normalizeSettings(Object.assign({}, previous, patch))
      const unchanged = Object.keys(next).every((key) => {
        if (key === 'pricing') return JSON.stringify(next.pricing) === JSON.stringify(previous.pricing)
        return next[key] === previous[key]
      })
      if (unchanged) return next
      settingsStore.set(next)
      lastPersistOk = storageWrite(SETTINGS_KEY, JSON.stringify(next))
      if (!lastPersistOk) warn('settings could not be persisted; they apply to this page only')
      return next
    }

    /** Reset every field (including the price table) to its default. */
    function resetSettings() {
      const next = normalizeSettings(undefined)
      settingsStore.set(next)
      lastPersistOk = storageWrite(SETTINGS_KEY, JSON.stringify(next))
      return next
    }

    // ── §8 tiny stores ──────────────────────────────────────────────────────
    // The observable primitive: what the slot system's `hooks` seat consumes
    // (`getSnapshot` / `subscribe`) and what the components read through
    // useSyncExternalStore.
    function createStore(initial) {
      let snapshot = initial
      const listeners = new Set()
      return {
        getSnapshot: () => snapshot,
        subscribe(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        set(next) {
          if (Object.is(next, snapshot)) return
          snapshot = next
          for (const listener of Array.from(listeners)) {
            try {
              listener()
            } catch (error) {
              warn('store listener failed', error)
            }
          }
        },
        /** Shallow-merge one object snapshot. */
        update(part) {
          this.set(Object.assign({}, snapshot, part))
        },
      }
    }

    const useSyncExternalStore = typeof React.useSyncExternalStore === 'function'
      ? React.useSyncExternalStore
      : function useSyncExternalStoreFallback(subscribe, getSnapshot) {
        const [snapshot, setSnapshot] = React.useState(getSnapshot)
        React.useEffect(() => {
          setSnapshot(getSnapshot)
          return subscribe(() => setSnapshot(getSnapshot()))
        }, [subscribe, getSnapshot])
        return snapshot
      }

    /** Subscribe one component to a store, optionally through a selector. */
    function useStore(store, selector) {
      const getSnapshot = React.useCallback(
        () => (typeof selector === 'function' ? selector(store.getSnapshot()) : store.getSnapshot()),
        [store, selector],
      )
      // The third argument keeps a server-rendered pass (or any host that
      // renders without subscriptions) working instead of throwing.
      return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)
    }

    function useSettings() {
      return useStore(settingsStore)
    }

    // ── §9 PriceBandService ─────────────────────────────────────────────────
    // One calendar shared by every plugin that needs DeepSeek's peak / off-peak
    // token pricing: the built-in fallback, the yearly automatic refresh from a
    // machine-readable mirror of the State Council notice, and the localStorage
    // cache — so consumers hold no calendar code and cannot disagree.
    const SERVICE_NAME = 'priceBand'

    /**
     * The shared calendar. Cordis registers this instance as `ctx.priceBand` on
     * the providing fiber and removes it when that fiber unloads.
     */
    class PriceBandService extends Service {
      /**
       * @param ctx - the plugin context that owns the service.
       * @param onStatus - called with the public status after every change.
       */
      constructor(ctx, onStatus) {
        super(ctx, SERVICE_NAME)
        this.fetchedDates = []
        this.dates = this.buildSet()
        this.listeners = new Set()
        this.status = this.snapshot('idle')
        this.onStatus = typeof onStatus === 'function' ? onStatus : null
        ctx.effect(() => {
          void this.refresh()
          const tick = setInterval(() => {
            void this.refresh()
          }, HOLIDAY_TICK_MS)
          // Only the yearly-fetch switch changes what this service can do; the
          // other settings must not trigger a network request.
          let lastFetch = settingsStore.getSnapshot().fetchHolidays
          const unsubscribe = settingsStore.subscribe(() => {
            const next = settingsStore.getSnapshot().fetchHolidays
            if (next === lastFetch) return
            lastFetch = next
            void this.refresh()
          })
          return () => {
            clearInterval(tick)
            unsubscribe()
          }
        }, 'billing-hud: calendar refresh')
      }

      buildSet() {
        const dates = expandSpans(HOLIDAY_SPANS)
        const overrides = readBandOverrides()
        if (Array.isArray(overrides.holidays)) {
          for (const date of overrides.holidays) {
            if (isDateKey(date)) dates.add(date)
          }
        }
        for (const date of this.fetchedDates) {
          if (isDateKey(date)) dates.add(date)
        }
        return dates
      }

      snapshot(status) {
        return {
          status,
          at: Date.now(),
          dates: this.dates.size,
          years: sortedYears(this.dates),
          timeZone: PEAK_TIME_ZONE,
        }
      }

      /**
       * @param now - the instant to classify (default: now).
       * @returns `'peak'` inside a weekday peak window, `'offPeak'` on weekends,
       *   Chinese statutory holidays, and the remaining hours.
       */
      resolveBand(now) {
        const overrides = readBandOverrides()
        if (overrides.band === 'peak' || overrides.band === 'offPeak') return overrides.band
        return bandAt(this.dates, now === undefined ? Date.now() : now)
      }

      /** @returns whether one `YYYY-MM-DD` counts as a Chinese statutory holiday. */
      isHoliday(date) {
        return this.dates.has(date)
      }

      /** @returns the refresh status published for diagnostics. */
      getSnapshot() {
        return this.status
      }

      /** @param listener - called after every refresh that changes the status. */
      subscribe(listener) {
        this.listeners.add(listener)
        return () => {
          this.listeners.delete(listener)
        }
      }

      publish(status) {
        this.status = this.snapshot(status)
        if (typeof window !== 'undefined') window.__DSH_HOLIDAY_TABLE__ = this.status
        if (this.onStatus !== null) this.onStatus(this.status)
        for (const listener of Array.from(this.listeners)) {
          try {
            listener(this.status)
          } catch (error) {
            warn('calendar listener failed', error)
          }
        }
      }

      /**
       * Refresh the calendar when the settings allow it, the cache is older
       * than a day, or it does not cover the current year; then union it over
       * the fallback spans.
       * @returns `'cache' | 'fetched' | 'offline' | 'disabled' | 'error'`.
       */
      async refresh() {
        try {
          if (!readSettings().fetchHolidays) {
            this.publish('disabled')
            return 'disabled'
          }
          if (typeof fetch !== 'function' || isFetchDisabled()) {
            const status = isFetchDisabled() ? 'disabled' : 'offline'
            this.publish(status)
            return status
          }
          const now = Date.now()
          const currentYear = Number(beijingClock(now).date.slice(0, 4))
          const fresh = (cached) => cached !== null
            && now - cached.fetchedAt < HOLIDAY_CACHE_TTL_MS
            && cached.years[String(currentYear)] !== undefined
          const cached = readHolidayCache()
          if (fresh(cached)) {
            this.adopt(cached.years, 'cache')
            return 'cache'
          }
          // A sibling consumer may be refreshing at the same moment; give its
          // write a chance to land before spending a request.
          await new Promise((resolve) => {
            setTimeout(resolve, 120 + Math.random() * 680)
          })
          const late = readHolidayCache()
          if (fresh(late)) {
            this.adopt(late.years, 'cache')
            return 'cache'
          }
          const years = cached === null ? {} : Object.assign({}, cached.years)
          const wanted = [currentYear, currentYear + 1]
          const results = await Promise.all(wanted.map((year) => fetchOffDays(year)))
          let updated = false
          for (let index = 0; index < wanted.length; index++) {
            const dates = results[index]
            if (dates === null) continue
            years[String(wanted[index])] = dates
            updated = true
          }
          if (updated) writeHolidayCache({ fetchedAt: Date.now(), years })
          this.adopt(years, updated ? 'fetched' : 'offline')
          return updated ? 'fetched' : 'offline'
        } catch (error) {
          warn('holiday refresh failed', error)
          this.publish('error')
          return 'error'
        }
      }

      adopt(years, status) {
        const flat = []
        for (const key of Object.keys(years)) {
          const list = years[key]
          if (!Array.isArray(list)) continue
          for (const date of list) {
            if (isDateKey(date)) flat.push(date)
          }
        }
        this.fetchedDates = flat
        this.dates = this.buildSet()
        this.publish(status)
      }
    }

    // ── §10 UI kit ──────────────────────────────────────────────────────────
    // Host-aligned metrics and tokens only: no fixed colours, no font families,
    // no sizes that ignore the user's content-font preference. One place to
    // change a control's geometry is here.
    const styles = Object.freeze({
      text: {
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        lineHeight: '18px',
      },
      hint: {
        color: 'var(--dsw-alias-label-tertiary)',
        fontSize: '11px',
        lineHeight: '16px',
      },
      field: {
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
        marginBottom: '16px',
        maxWidth: '560px',
      },
      input: {
        boxSizing: 'border-box',
        height: '28px',
        padding: '0 8px',
        border: '.5px solid var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-sm)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        fontFamily: 'inherit',
      },
      button: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        boxSizing: 'border-box',
        height: '26px',
        padding: '0 10px',
        border: '.5px solid var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-sm)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        fontFamily: 'inherit',
        cursor: 'pointer',
      },
      buttonPrimary: {
        borderColor: 'var(--dsw-alias-state-business-primary)',
        color: 'var(--dsw-alias-state-business-primary)',
      },
      buttonDanger: {
        color: 'var(--dsw-alias-state-error-primary)',
      },
      error: {
        color: 'var(--dsw-alias-state-error-primary)',
        fontSize: '11px',
        lineHeight: '16px',
      },
      success: {
        color: 'var(--dsw-alias-state-success-primary)',
        fontSize: '11px',
        lineHeight: '16px',
      },
      card: {
        boxSizing: 'border-box',
        padding: '10px 12px',
        border: '.5px solid var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-md)',
        background: 'var(--dsw-alias-bg-layer-1)',
        display: 'grid',
        gridTemplateColumns: 'max-content 1fr',
        columnGap: '12px',
        rowGap: '4px',
        alignItems: 'baseline',
      },
    })

    /** The row's top-up link needs hover and focus styling the inline face cannot express. */
    const ROW_CSS = [
      ':where(.dsh-billing-hud-topup:hover){background:var(--dsw-alias-interactive-bg-hover)}',
      ':where(.dsh-billing-hud-topup:focus-visible){outline:var(--dsw-focus-ring-width,2px) solid ',
      'var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
    ].join('')

    function CostIcon() {
      // A banknote, not a currency glyph: the amount already carries its own
      // symbol (`¥1.40`), and a second ¥ beside it reads as a duplicate.
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        'aria-hidden': true,
        focusable: 'false',
        style: { flex: 'none' },
      }, h('g', {
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.3,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
        h('rect', { x: 1.7, y: 4.3, width: 12.6, height: 7.4, rx: 1.5 }),
        h('circle', { cx: 8, cy: 8, r: 1.7 }),
        h('path', { d: 'M4.4 6.9v2.2' }),
        h('path', { d: 'M11.6 6.9v2.2' }),
      ))
    }

    function WalletIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        'aria-hidden': true,
        focusable: 'false',
        style: { flex: 'none' },
      }, h('g', {
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.3,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
        h('path', { d: 'M2.4 5.6a1.4 1.4 0 0 1 1.4-1.4h7.4a1.4 1.4 0 0 1 1.4 1.4v.6H3.8' }),
        h('path', { d: 'M2.4 5.6v5.2a1.4 1.4 0 0 0 1.4 1.4h8.4a1.4 1.4 0 0 0 1.4-1.4V7.4a1.4 1.4 0 0 0-1.4-1.4H3.8' }),
        h('path', { d: 'M11 9.3h.9' }),
      ))
    }

    function Dot(props) {
      return h('span', {
        'aria-hidden': true,
        style: {
          width: '6px',
          height: '6px',
          borderRadius: '50%',
          flex: 'none',
          background: props.color,
        },
      })
    }

    /**
     * A readout must never take the composer or the sidebar down with it: a
     * render error retires this boundary for the rest of the page and leaves
     * one warning behind, instead of propagating into the host tree.
     */
    class ErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      static getDerivedStateFromError() {
        return { failed: true }
      }

      componentDidCatch(error) {
        warn(this.props.label + ' failed to render; it stays hidden until the page reloads', error)
      }

      render() {
        return this.state.failed ? null : this.props.children
      }
    }

    function guarded(label, Component) {
      function Guarded(props) {
        return h(ErrorBoundary, { label }, h(Component, props))
      }
      Guarded.displayName = 'Guarded(' + label + ')'
      return Guarded
    }

    function Field(props) {
      const hintId = props.hint === undefined ? undefined : props.id + '-hint'
      return h('div', { style: styles.field },
        h('label', { htmlFor: props.id, style: styles.text }, props.label),
        props.children,
        props.hint === undefined ? null : h('div', { id: hintId, style: styles.hint }, props.hint),
        props.error === undefined ? null : h('div', { style: styles.error, role: 'alert' }, props.error),
      )
    }

    function Toggle(props) {
      return h('div', { style: styles.field },
        h('label', {
          htmlFor: props.id,
          style: { display: 'flex', alignItems: 'center', gap: '7px', ...styles.text },
        },
          h('input', {
            id: props.id,
            type: 'checkbox',
            checked: props.checked,
            onChange: (event) => props.onChange(event.target.checked),
          }),
          h('span', null, props.label),
        ),
        props.hint === undefined ? null : h('div', { style: styles.hint }, props.hint),
      )
    }

    /**
     * A text field that commits on blur or Enter instead of on every keystroke:
     * normalising (and therefore rewriting) the value mid-edit would move the
     * caret and make the field impossible to clear.
     */
    function TextDraftInput(props) {
      const [draft, setDraft] = React.useState(String(props.value))
      React.useEffect(() => {
        setDraft(String(props.value))
      }, [props.value])
      const commit = () => {
        if (draft === String(props.value)) return
        props.onCommit(draft)
      }
      return h('input', {
        id: props.id,
        type: 'text',
        value: draft,
        maxLength: props.maxLength,
        spellCheck: false,
        autoComplete: 'off',
        'aria-describedby': props.hintId,
        onChange: (event) => setDraft(event.target.value),
        onBlur: commit,
        onKeyDown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            event.currentTarget.blur()
          }
        },
        style: Object.assign({}, styles.input, props.width === undefined ? {} : { width: props.width }),
      })
    }

    function NumberInput(props) {
      const [draft, setDraft] = React.useState(String(props.value))
      const [invalid, setInvalid] = React.useState(false)
      React.useEffect(() => {
        setDraft(String(props.value))
        setInvalid(false)
      }, [props.value])
      const commit = () => {
        const parsed = Number(draft)
        if (!Number.isFinite(parsed)) {
          setInvalid(true)
          return
        }
        setInvalid(false)
        props.onCommit(parsed)
      }
      return h('input', {
        id: props.id,
        type: 'number',
        inputMode: 'numeric',
        min: props.min,
        max: props.max,
        step: props.step,
        value: draft,
        'aria-describedby': props.hintId,
        'aria-invalid': invalid ? 'true' : undefined,
        onChange: (event) => {
          setDraft(event.target.value)
          setInvalid(false)
        },
        onBlur: commit,
        onKeyDown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            event.currentTarget.blur()
          }
        },
        style: Object.assign({}, styles.input, { width: props.width === undefined ? '110px' : props.width }),
      })
    }

    function Select(props) {
      return h('select', {
        id: props.id,
        value: props.value,
        'aria-describedby': props.hintId,
        onChange: (event) => props.onChange(event.target.value),
        style: Object.assign({}, styles.input, { paddingRight: '4px' }),
      }, props.options.map((option) => h('option', { key: option.value, value: option.value }, option.label)))
    }

    function Button(props) {
      const variant = props.variant === 'primary'
        ? styles.buttonPrimary
        : props.variant === 'danger' ? styles.buttonDanger : {}
      return h('button', {
        type: 'button',
        onClick: props.onClick,
        disabled: props.disabled,
        style: Object.assign({}, styles.button, variant, props.disabled ? { opacity: 0.5, cursor: 'default' } : {}),
      }, props.children)
    }

    function Diagnostics(props) {
      const rows = props.rows.filter((row) => row !== null)
      if (rows.length === 0) return null
      return h('div', { style: styles.card },
        rows.map((row) => [
          h('div', { key: row.label + '-k', style: styles.hint }, row.label),
          h('div', { key: row.label + '-v', style: styles.text }, row.value),
        ]))
    }

    // ── §11 readouts ────────────────────────────────────────────────────────
    /** Translate through the slot's locale seat, falling back to the key itself. */
    function translator(props) {
      const translate = typeof props.translate === 'function' ? props.translate : null
      return (key, params) => {
        if (translate === null) return key
        try {
          return translate(key, params)
        } catch {
          return key
        }
      }
    }

    /** `zh-CN` and `zh-TW` both format like `zh`; anything else formats like `en`. */
    function normalizeLocale(value) {
      const id = typeof value === 'string' ? value.toLowerCase() : ''
      if (id.startsWith('zh')) return 'zh'
      if (id.startsWith('en')) return 'en'
      return undefined
    }

    /** The active UI language, read at render time so a language switch is picked up. */
    function renderLocale(props) {
      if (typeof props.localeOf !== 'function') return undefined
      try {
        return normalizeLocale(props.localeOf())
      } catch {
        return undefined
      }
    }

    /** The band clock: re-renders only when the shared schedule says the band may have changed. */
    function renderNow(props) {
      if (typeof props.useClock !== 'function') return Date.now()
      const tick = props.useClock((value) => value)
      return Number.isFinite(tick) && tick > 0 ? tick : Date.now()
    }

    function formatInteger(value, locale) {
      return numberFormat(locale || 'en-US', { maximumFractionDigits: 0 }).format(Math.round(value))
    }

    /**
     * Composer-dock control. Copy of the host pill metrics: 12 px text, 1 px
     * vertical / 8 px horizontal padding, 6 px gap, tabular figures, tertiary
     * label colour from the host theme.
     */
    function CostReadout(props) {
      // Hooks first, unconditionally: the settings switch below may hide the
      // control between renders, and a skipped hook would break the tree.
      const settings = useSettings()
      const usage = typeof props.useProjection === 'function' ? props.useProjection('tokenUsage') : undefined
      const selection = typeof props.useProjection === 'function' ? props.useProjection('modelSelection') : undefined
      const now = renderNow(props)
      const locale = renderLocale(props)

      if (settings.showCost === false) return null
      if (!isPlainObject(usage)) return null
      const spent = tokens(usage.uncachedInputTokens) + tokens(usage.cacheReadTokens)
        + tokens(usage.cacheWriteTokens) + tokens(usage.outputTokens)
      if (spent === 0) return null
      const tr = translator(props)

      // `modelSelection` publishes the routed choice as `lastUsed` (what already
      // ran) and `next` (the pending route). Tokens already spent were billed on
      // the former, so it wins; a brand-new session may only have `next`.
      let choice = null
      if (isPlainObject(selection)) {
        for (const candidate of [selection.lastUsed, selection.next, selection.current]) {
          if (isPlainObject(candidate)) {
            choice = candidate
            break
          }
        }
      }
      const model = choice !== null && typeof choice.model === 'string' ? choice.model : undefined
      const provider = choice !== null && typeof choice.provider === 'string' ? choice.provider : undefined
      const pricing = pricingOf(settings)
      const band = typeof props.bandOf === 'function' ? props.bandOf(now, settings) : bandAt(null, now)
      const priced = priceUsage(usage, model, provider, band, pricing)
      if (priced === null) return null

      const money = formatCost(priced.cost, settings.currency, locale)
      const lines = [
        tr('cost.tooltip.title', { model: priced.model }),
        tr(priced.band === 'peak' ? 'cost.tooltip.band.peak' : 'cost.tooltip.band.offPeak'),
        tr('cost.tooltip.cacheMiss', {
          tokens: formatInteger(priced.cacheMiss, locale),
          price: String(priced.rates.cacheMiss),
        }),
      ]
      if (priced.cacheRead > 0) {
        lines.push(tr('cost.tooltip.cacheRead', {
          tokens: formatInteger(priced.cacheRead, locale),
          price: String(priced.rates.cacheRead),
        }))
      }
      lines.push(tr('cost.tooltip.output', {
        tokens: formatInteger(priced.output, locale),
        price: String(priced.rates.output),
      }))
      if (priced.cacheWrite > 0) lines.push(tr('cost.tooltip.cacheWrite', { tokens: formatInteger(priced.cacheWrite, locale) }))
      lines.push(tr('cost.tooltip.total', { amount: money }))
      lines.push(tr('cost.tooltip.note'))
      const tooltip = lines.join('\n')
      const ariaLabel = tr('cost.aria', { amount: money })

      return h('span', {
        style: {
          display: 'inline-flex',
          minWidth: 0,
          fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
          lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
        },
        'data-composer-stat': 'cost',
        'data-token-cost-total': priced.total,
        'data-token-cost-band': priced.band,
        'data-token-cost-model': priced.model,
      }, h('span', {
        title: tooltip,
        'aria-label': ariaLabel,
        role: 'note',
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          padding: '1px 8px',
          borderRadius: 'var(--dsw-radius-sm)',
          color: 'var(--dsw-alias-label-tertiary)',
          font: 'inherit',
          fontVariantNumeric: 'tabular-nums',
          lineHeight: 'inherit',
          whiteSpace: 'nowrap',
          maxWidth: '100%',
        },
      },
        h(CostIcon),
        h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, money),
      ))
    }

    /**
     * Sidebar footer row: the signed-in account's remaining balance, the current
     * token-price band, and a top-up action, sitting directly above the account
     * avatar. Renders nothing when no credential is stored, when the settings
     * switch it off, and while the sidebar is collapsed to its icon rail.
     */
    function AccountBalance(props) {
      // Hooks first: `wide`, the settings switch, and the account state can all
      // hide this row on a later render.
      const settings = useSettings()
      const state = typeof props.useBalance === 'function' ? props.useBalance((value) => value) : undefined
      const now = renderNow(props)
      const locale = renderLocale(props)
      const tr = translator(props)
      if (props.wide === false) return null
      if (settings.showBalance === false) return null
      if (!isPlainObject(state)) return null
      const view = state.view
      if (!isPlainObject(view) || view.status !== 'credential-stored') return null

      const wallets = state.wallets
      const failed = state.failed === true
      let amountText
      if (wallets === undefined) amountText = tr('balance.loading')
      else if (wallets === null || failed) amountText = tr('balance.failed')
      else if (wallets.length === 0) amountText = tr('balance.unknown')
      else amountText = joinWallets(wallets, locale)
      const known = wallets !== undefined && wallets !== null && !failed && wallets.length > 0

      const lines = []
      if (known) {
        lines.push(tr('tooltip.recharge', { amount: amountText }))
        const bonus = positiveWallets(state.bonusWallets)
        if (bonus.length > 0) lines.push(tr('tooltip.bonus', { amount: joinWallets(bonus, locale) }))
      } else if (failed) {
        lines.push(tr('tooltip.failed'))
      } else if (wallets === undefined) {
        lines.push(tr('balance.loading'))
      } else {
        lines.push(tr('tooltip.empty'))
      }
      lines.push(tr('tooltip.hint'))
      const tooltip = lines.join('\n')

      const topUpUrl = isPlainObject(view.links) && typeof view.links.topUpUrl === 'string'
        ? view.links.topUpUrl
        : null

      const readout = [
        h(WalletIcon, { key: 'icon' }),
        h('span', {
          key: 'amount',
          title: tooltip,
          'aria-label': tr('balance.aria', { amount: amountText }),
          style: {
            color: known ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-tertiary)',
            fontVariantNumeric: 'tabular-nums',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          },
        }, tr('balance.label') + ' ' + amountText),
      ]

      // The current token-price band, immediately left of the top-up action: a
      // state dot plus Peak / Off-peak.
      const band = typeof props.bandOf === 'function' ? props.bandOf(now) : bandAt(null, now)
      const bandTip = tr(band === 'peak' ? 'band.peak.tip' : 'band.offPeak.tip')
      const trailing = [
        h('span', {
          key: 'band',
          'data-price-band': band,
          title: bandTip,
          'aria-label': bandTip,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '5px',
            color: 'var(--dsw-alias-label-tertiary)',
            whiteSpace: 'nowrap',
            flex: 'none',
            cursor: 'default',
          },
        }, [
          h(Dot, {
            key: 'dot',
            color: band === 'peak'
              ? 'var(--dsw-alias-state-warn-primary)'
              : 'var(--dsw-alias-state-success-primary)',
          }),
          h('span', { key: 'label' }, tr(band === 'peak' ? 'band.peak' : 'band.offPeak')),
        ]),
      ]

      if (topUpUrl !== null) {
        trailing.push(h('a', {
          key: 'topup',
          className: 'dsh-billing-hud-topup',
          href: topUpUrl,
          target: '_blank',
          rel: 'noreferrer',
          title: tr('topUp.aria'),
          'aria-label': tr('topUp.aria'),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            boxSizing: 'border-box',
            height: '22px',
            padding: '0 9px',
            border: '.5px solid var(--dsw-alias-border-l3)',
            borderRadius: 'var(--dsw-radius-md)',
            color: 'var(--dsw-alias-label-primary)',
            fontSize: '12px',
            lineHeight: '18px',
            textDecoration: 'none',
            whiteSpace: 'nowrap',
            flex: 'none',
          },
        }, tr('topUp')))
      }

      const stateName = known ? 'ready' : failed ? 'failed' : wallets === undefined ? 'loading' : 'empty'
      return h('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          boxSizing: 'border-box',
          width: '100%',
          height: '28px',
          padding: '0 2px',
          fontSize: '12px',
          lineHeight: '18px',
          minWidth: 0,
        },
        'data-account-balance': stateName,
        'data-account-balance-amount': amountText,
        'data-account-balance-row': '',
      }, [
        h('style', { key: 'css', dangerouslySetInnerHTML: { __html: ROW_CSS } }),
        h('span', {
          key: 'readout',
          style: { display: 'inline-flex', alignItems: 'center', gap: '5px', minWidth: 0 },
        }, readout),
        // The live region announces a settled amount once, not every poll.
        h('span', {
          key: 'live',
          role: 'status',
          'aria-live': 'polite',
          style: {
            position: 'absolute',
            width: '1px',
            height: '1px',
            padding: 0,
            margin: '-1px',
            overflow: 'hidden',
            clip: 'rect(0 0 0 0)',
            whiteSpace: 'nowrap',
            border: 0,
          },
        }, known ? tr('balance.aria', { amount: amountText }) : ''),
        h('span', {
          key: 'trailing',
          style: { display: 'inline-flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 'none' },
        }, trailing),
      ])
    }

    // ── §12 settings page ───────────────────────────────────────────────────
    const STATUS_LABEL_KEYS = Object.freeze({
      idle: 'calendar.status.idle',
      cache: 'calendar.status.cache',
      fetched: 'calendar.status.fetched',
      offline: 'calendar.status.offline',
      disabled: 'calendar.status.disabled',
      error: 'calendar.status.error',
    })

    function BillingHudSettings(props) {
      const settings = useSettings()
      const balance = typeof props.useBalance === 'function' ? props.useBalance((value) => value) : undefined
      const calendar = typeof props.useCalendar === 'function' ? props.useCalendar((value) => value) : undefined
      const now = renderNow(props)
      const tr = translator(props)
      const [pricingText, setPricingText] = React.useState(() => serializePricing(settings.pricing))
      const [pricingError, setPricingError] = React.useState(null)
      const [pricingDirty, setPricingDirty] = React.useState(false)
      const [savedAt, setSavedAt] = React.useState(0)
      const [confirmedResetAt, setConfirmedResetAt] = React.useState(0)
      const [persistFailed, setPersistFailed] = React.useState(false)

      React.useEffect(() => {
        if (savedAt === 0) return undefined
        const timer = setTimeout(() => setSavedAt(0), 1600)
        return () => clearTimeout(timer)
      }, [savedAt])

      React.useEffect(() => {
        if (confirmedResetAt === 0) return undefined
        const timer = setTimeout(() => setConfirmedResetAt(0), 4000)
        return () => clearTimeout(timer)
      }, [confirmedResetAt])

      // Another tab (or the price table's own reset) changed the stored value.
      React.useEffect(() => {
        if (!pricingDirty) setPricingText(serializePricing(settings.pricing))
      }, [settings.pricing, pricingDirty])

      const save = (patch) => {
        writeSettings(patch)
        setSavedAt(Date.now())
        setPersistFailed(lastPersistOk === false)
      }

      const applyPricing = () => {
        const text = pricingText.trim()
        if (text === '' || text === '{}') {
          setPricingError(null)
          setPricingDirty(false)
          save({ pricing: null })
          return
        }
        let parsed
        try {
          parsed = JSON.parse(text)
        } catch (error) {
          setPricingError({ code: 'json', path: '', message: String(error && error.message ? error.message : error) })
          return
        }
        const checked = validatePricingOverride(parsed)
        if (!checked.ok) {
          setPricingError(checked)
          return
        }
        setPricingError(null)
        setPricingDirty(false)
        save({ pricing: checked.value })
      }

      const resetPricing = () => {
        setPricingText('{}')
        setPricingError(null)
        setPricingDirty(false)
        save({ pricing: null })
      }

      const resetAll = () => {
        if (confirmedResetAt === 0) {
          setConfirmedResetAt(Date.now())
          return
        }
        setConfirmedResetAt(0)
        resetSettings()
        setPricingText('{}')
        setPricingError(null)
        setPricingDirty(false)
        setSavedAt(Date.now())
      }

      const pricingErrorText = pricingError === null
        ? undefined
        : pricingError.code === 'json'
          ? tr('settings.pricing.invalidJson', { message: pricingError.message })
          : tr('settings.pricing.error.' + pricingError.code, { path: pricingError.path })

      const band = typeof props.bandOf === 'function' ? props.bandOf(now, settings) : bandAt(null, now)
      const calendarStatus = isPlainObject(calendar) ? calendar.status : 'idle'
      const statusLabel = tr(STATUS_LABEL_KEYS[calendarStatus] === undefined ? STATUS_LABEL_KEYS.idle : STATUS_LABEL_KEYS[calendarStatus])
      const modelCount = Object.keys(BASE_PRICING.models).length
      const customModels = settings.pricing !== null && isPlainObject(settings.pricing.models)
        ? Object.keys(settings.pricing.models).length
        : 0

      const diagnostics = [
        { label: tr('settings.diagnostics.band'), value: tr(band === 'peak' ? 'band.peak' : 'band.offPeak') },
        {
          label: tr('settings.diagnostics.calendar'),
          value: statusLabel + (isPlainObject(calendar) && Array.isArray(calendar.years) && calendar.years.length > 0
            ? ' · ' + calendar.years.join(', ')
            : ''),
        },
        {
          label: tr('settings.diagnostics.balance'),
          value: isPlainObject(balance) && balance.lastReadAt > 0
            ? tr('settings.diagnostics.balanceAt', { time: new Date(balance.lastReadAt).toLocaleTimeString() })
            : tr('settings.diagnostics.none'),
        },
        {
          label: tr('settings.diagnostics.pricing'),
          value: customModels === 0
            ? tr('settings.diagnostics.pricingBuiltin', { count: String(modelCount), fallback: BASE_PRICING.fallback })
            : tr('settings.diagnostics.pricingCustom', { count: String(customModels), fallback: BASE_PRICING.fallback }),
        },
        { label: tr('settings.diagnostics.version'), value: VERSION },
      ]

      return h('div', {
        style: { padding: '4px 0 12px', display: 'flex', flexDirection: 'column' },
        'data-billing-hud-settings': '',
      },
        h('h3', { style: { margin: '0 0 4px', fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } },
          tr('settings.heading')),
        h('p', { style: { ...styles.hint, margin: '0 0 16px' } }, tr('settings.intro')),

        h(Toggle, {
          id: 'billing-hud-show-cost',
          checked: settings.showCost,
          label: tr('settings.showCost'),
          hint: tr('settings.showCost.hint'),
          onChange: (checked) => save({ showCost: checked }),
        }),
        h(Toggle, {
          id: 'billing-hud-show-balance',
          checked: settings.showBalance,
          label: tr('settings.showBalance'),
          hint: tr('settings.showBalance.hint'),
          onChange: (checked) => save({ showBalance: checked }),
        }),
        h(Toggle, {
          id: 'billing-hud-fetch-holidays',
          checked: settings.fetchHolidays,
          label: tr('settings.fetchHolidays'),
          hint: tr('settings.fetchHolidays.hint'),
          onChange: (checked) => save({ fetchHolidays: checked }),
        }),

        h(Field, { id: 'billing-hud-band', label: tr('settings.bandMode'), hint: tr('settings.bandMode.hint') },
          h(Select, {
            id: 'billing-hud-band',
            hintId: 'billing-hud-band-hint',
            value: settings.bandMode,
            onChange: (value) => save({ bandMode: value }),
            options: [
              { value: 'auto', label: tr('settings.bandMode.auto') },
              { value: 'peak', label: tr('settings.bandMode.peak') },
              { value: 'offPeak', label: tr('settings.bandMode.offPeak') },
            ],
          }),
        ),

        h(Field, { id: 'billing-hud-currency', label: tr('settings.currency'), hint: tr('settings.currency.hint') },
          h(TextDraftInput, {
            id: 'billing-hud-currency',
            value: settings.currency,
            maxLength: 4,
            width: '88px',
            hintId: 'billing-hud-currency-hint',
            onCommit: (value) => save({ currency: value }),
          }),
        ),

        h(Field, {
          id: 'billing-hud-interval',
          label: tr('settings.interval'),
          hint: tr('settings.interval.hint'),
        },
          h(NumberInput, {
            id: 'billing-hud-interval',
            value: settings.balanceRefreshSeconds,
            min: REFRESH_FLOOR_SECONDS,
            max: REFRESH_CEILING_SECONDS,
            step: 5,
            hintId: 'billing-hud-interval-hint',
            onCommit: (value) => save({ balanceRefreshSeconds: value }),
          }),
        ),

        h('div', { style: { ...styles.field, maxWidth: '640px' } },
          h('label', { htmlFor: 'billing-hud-pricing', style: styles.text }, tr('settings.pricing')),
          h('textarea', {
            id: 'billing-hud-pricing',
            value: pricingText,
            spellCheck: false,
            rows: 10,
            'aria-describedby': 'billing-hud-pricing-hint',
            'aria-invalid': pricingError === null ? undefined : 'true',
            onChange: (event) => {
              setPricingText(event.target.value)
              setPricingDirty(true)
              setPricingError(null)
            },
            style: Object.assign({}, styles.input, {
              height: 'auto',
              padding: '8px',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
              fontSize: '11px',
              lineHeight: '16px',
              resize: 'vertical',
            }),
          }),
          h('div', { id: 'billing-hud-pricing-hint', style: styles.hint }, tr('settings.pricing.hint')),
          pricingErrorText === undefined ? null : h('div', { style: styles.error, role: 'alert' }, pricingErrorText),
          h('div', { style: { display: 'flex', gap: '8px', marginTop: '8px' } },
            h(Button, { variant: 'primary', onClick: applyPricing }, tr('settings.pricing.apply')),
            h(Button, { onClick: resetPricing }, tr('settings.pricing.reset')),
          ),
        ),

        h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '18px' } },
          h(Button, { variant: confirmedResetAt === 0 ? undefined : 'danger', onClick: resetAll },
            confirmedResetAt === 0 ? tr('settings.resetAll') : tr('settings.resetAll.confirm')),
          savedAt !== 0 ? h('span', { style: styles.success, role: 'status' }, tr('settings.saved')) : null,
          savedAt !== 0 && persistFailed
            ? h('span', { style: styles.error, role: 'alert' }, tr('settings.persistFailed'))
            : null,
        ),

        h('h4', { style: { ...styles.text, margin: '0 0 6px', fontWeight: 600 } }, tr('settings.diagnostics.title')),
        h(Diagnostics, { rows: diagnostics }),
      )
    }

    function serializePricing(pricing) {
      return JSON.stringify(isPlainObject(pricing) ? pricing : {}, null, 2)
    }

    // ── §13 account reader ──────────────────────────────────────────────────
    // One reader owns the only account traffic: it follows the configured
    // interval, pauses while the window is hidden, backs off after failures,
    // refreshes on focus and on settings changes, and stops on unload.
    const FOCUS_THROTTLE_MS = 15000
    const FAILURE_BACKOFF_MS = Object.freeze([30000, 60000, 120000, 300000])

    function createBalanceReader(ctx) {
      const store = createStore({
        view: undefined,
        wallets: undefined,
        bonusWallets: [],
        failed: false,
        lastReadAt: 0,
        nextReadAt: 0,
        failures: 0,
      })
      let disposed = false
      let reading = false
      let lastAttemptAt = 0
      let timer = 0

      const now = () => Date.now()
      const intervalMs = () => clamp(
        toFiniteNumber(settingsStore.getSnapshot().balanceRefreshSeconds, 60),
        REFRESH_FLOOR_SECONDS,
        REFRESH_CEILING_SECONDS,
      ) * 1000
      const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden'

      function schedule(delayMs) {
        clearTimeout(timer)
        if (disposed) return
        const delay = clamp(delayMs, 250, HOUR_MS)
        timer = setTimeout(() => {
          void read('timer')
        }, delay)
      }

      function applyFailure(reason) {
        const failures = store.getSnapshot().failures + 1
        const backoff = FAILURE_BACKOFF_MS[Math.min(failures - 1, FAILURE_BACKOFF_MS.length - 1)]
        store.update({ wallets: null, failed: true, failures, nextReadAt: now() + backoff })
        debugLog('balance read failed (' + reason + '), retrying in ' + backoff + 'ms')
        schedule(backoff)
      }

      /** Read sign-in state, then the wallets that state allows. */
      async function read(reason) {
        if (disposed) return
        if (reading) {
          // A manual read is in flight; keep the timer chain alive.
          schedule(Math.max(500, intervalMs() / 4))
          return
        }
        if (!visible() && reason === 'timer') {
          store.update({ nextReadAt: now() + MINUTE_MS })
          schedule(MINUTE_MS)
          return
        }
        if (!settingsStore.getSnapshot().showBalance) {
          store.update({ nextReadAt: 0 })
          clearTimeout(timer)
          return
        }
        const due = store.getSnapshot().nextReadAt
        if (reason === 'timer' && due > 0 && now() < due) {
          schedule(due - now())
          return
        }
        // `remote.account` is a namespace proxy: the dotted inject entry above is
        // what authorizes both this property read and the calls made on it.
        let account
        try {
          account = ctx.remote === undefined || ctx.remote === null ? undefined : ctx.remote.account
        } catch (error) {
          warn('account remote is not readable', error)
          account = undefined
        }
        if (account === undefined || account === null
          || typeof account.getState !== 'function' || typeof account.getBalance !== 'function') {
          applyFailure('account remote unavailable')
          return
        }
        reading = true
        lastAttemptAt = now()
        try {
          const stateResult = await account.getState()
          if (disposed) return
          if (!stateResult || stateResult.ok !== true) {
            applyFailure('getState')
            return
          }
          const view = stateResult.value
          if (!isPlainObject(view)) {
            applyFailure('getState shape')
            return
          }
          if (view.status !== 'credential-stored') {
            store.update({
              view,
              wallets: undefined,
              bonusWallets: [],
              failed: false,
              failures: 0,
              lastReadAt: now(),
              nextReadAt: now() + intervalMs(),
            })
            schedule(intervalMs())
            return
          }
          store.update({ view, failed: false })
          const balanceResult = await account.getBalance(clientMetadata(ctx))
          if (disposed) return
          if (!balanceResult || balanceResult.ok !== true) {
            applyFailure('getBalance')
            return
          }
          const balance = balanceResult.value
          if (!isPlainObject(balance)) {
            store.update({
              wallets: null,
              bonusWallets: [],
              failed: false,
              failures: 0,
              lastReadAt: now(),
              nextReadAt: now() + intervalMs(),
            })
            schedule(intervalMs())
            return
          }
          if (balance.status !== 'ready') {
            applyFailure('balance status')
            return
          }
          store.update({
            wallets: sumWallets(balance.value),
            bonusWallets: Array.isArray(balance.bonusWallets) ? balance.bonusWallets : [],
            failed: false,
            failures: 0,
            lastReadAt: now(),
            nextReadAt: now() + intervalMs(),
          })
          schedule(intervalMs())
        } catch (error) {
          if (disposed) return
          warn('account read failed', error)
          applyFailure('exception')
        } finally {
          reading = false
        }
      }

      /** Ask for a read now, subject to the focus throttle. */
      function request(reason) {
        if (disposed || reading) return
        if (!settingsStore.getSnapshot().showBalance) return
        // Throttle on the last attempt, not the last success: a failing
        // account must not be hammered by every alt-tab.
        if (reason === 'focus' && lastAttemptAt > 0 && now() - lastAttemptAt < FOCUS_THROTTLE_MS) {
          schedule(Math.max(250, intervalMs()))
          return
        }
        void read(reason)
      }

      let lastShowBalance = settingsStore.getSnapshot().showBalance
      let lastInterval = settingsStore.getSnapshot().balanceRefreshSeconds
      const unsubscribeSettings = settingsStore.subscribe(() => {
        const settings = settingsStore.getSnapshot()
        const relevant = settings.showBalance !== lastShowBalance
          || settings.balanceRefreshSeconds !== lastInterval
        lastShowBalance = settings.showBalance
        lastInterval = settings.balanceRefreshSeconds
        // Only the two switches this reader obeys are worth a request; changing
        // the currency or the price table must not touch the account.
        if (!relevant) return
        if (!settings.showBalance) {
          clearTimeout(timer)
          store.update({ nextReadAt: 0 })
          return
        }
        request('settings')
      })

      const onVisibility = () => {
        if (visible()) request('focus')
      }
      const onFocus = () => request('focus')
      if (typeof window !== 'undefined') {
        window.addEventListener('focus', onFocus)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
      }
      request('start')

      return {
        store,
        request,
        dispose() {
          disposed = true
          clearTimeout(timer)
          unsubscribeSettings()
          if (typeof window !== 'undefined') {
            window.removeEventListener('focus', onFocus)
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
          }
        },
      }
    }

    /** The calling UI's Platform identity, read at call time. */
    function clientMetadata(ctx) {
      let version = '0.0.0'
      const boot = typeof globalThis === 'undefined' ? undefined : globalThis.__DSH_BOOT__
      if (isPlainObject(boot) && isPlainObject(boot.release)
        && typeof boot.release.version === 'string' && boot.release.version !== '') {
        version = boot.release.version
      }
      let locale = 'en'
      try {
        const snapshot = ctx.locale.getSnapshot()
        if (isPlainObject(snapshot) && typeof snapshot.active === 'string' && snapshot.active !== '') {
          locale = snapshot.active
        }
      } catch {
        /* the locale seat is optional for this call */
      }
      return {
        version,
        locale,
        timezoneOffsetSeconds: -(new Date()).getTimezoneOffset() * 60,
      }
    }

    // ── §14 plugin ──────────────────────────────────────────────────────────
    // Copy lives beside the plugin rather than in the UI: every visible string
    // is translated through the host locale service, and an unknown key is a
    // visible defect the settings page test below catches.
    const DICTIONARIES = {
      zh: {
        'cost.tooltip.title': '费用估算（{model}）',
        'cost.tooltip.band.peak': '当前按高峰时段单价估算',
        'cost.tooltip.band.offPeak': '当前按空闲时段单价估算',
        'cost.tooltip.cacheMiss': '输入（缓存未命中）{tokens} tok × {price}/M',
        'cost.tooltip.cacheRead': '输入（缓存命中）{tokens} tok × {price}/M',
        'cost.tooltip.output': '输出 {tokens} tok × {price}/M',
        'cost.tooltip.cacheWrite': '其中缓存写入 {tokens} tok，按未命中计价',
        'cost.tooltip.total': '合计 {amount}',
        'cost.tooltip.note': '按整条会话的 token 投影与当前模型单价估算；实际账单以平台为准',
        'cost.aria': '本会话费用估算 {amount}',
        'balance.label': '余额',
        'balance.loading': '读取中',
        'balance.failed': '读取失败',
        'balance.unknown': '—',
        'balance.aria': '当前账户余额 {amount}',
        'topUp': '充值',
        'topUp.aria': '前往 DeepSeek 开放平台充值',
        'tooltip.recharge': '充值余额：{amount}',
        'tooltip.bonus': '赠金：{amount}',
        'tooltip.failed': '余额读取失败，稍后会自动重试',
        'tooltip.empty': '平台未返回钱包余额',
        'tooltip.hint': '点击“充值”在浏览器中打开开放平台',
        'band.peak': '高峰',
        'band.offPeak': '空闲',
        'band.peak.tip': '高峰时段：周一至周五 9:00–12:00、14:00–18:00（北京时间，法定节假日除外），token 单价为 2 倍',
        'band.offPeak.tip': '空闲时段：高峰以外的时间，含周末与中国法定节假日全天，token 单价为一半',
        'settings.tab': '计费悬浮条',
        'settings.heading': '计费悬浮条',
        'settings.intro': '以下设置保存在本机浏览器（localStorage），只影响你自己的界面，不会同步到别处。',
        'settings.showCost': '显示输入框下方的会话花费',
        'settings.showCost.hint': '按本会话 token 投影和当前模型单价估算，悬停可看分行明细。',
        'settings.showBalance': '显示侧边栏的账户余额',
        'settings.showBalance.hint': '只读取本机已登录账号的余额；关闭后不再发起任何账户请求。',
        'settings.fetchHolidays': '按年拉取中国法定节假日',
        'settings.fetchHolidays.hint': '关闭后仅用内置的 2026 年区间判断高峰与空闲。',
        'settings.bandMode': '时段判定',
        'settings.bandMode.hint': '“自动”按北京时间与法定节假日判定；固定档位只影响花费读数，便于对账或截图。',
        'settings.bandMode.auto': '自动（北京时间 + 节假日）',
        'settings.bandMode.peak': '固定高峰',
        'settings.bandMode.offPeak': '固定空闲',
        'settings.currency': '货币符号',
        'settings.currency.hint': '花费读数用的符号，最长 4 个字符，例如 ¥、$、CNY。',
        'settings.interval': '余额刷新间隔（秒）',
        'settings.interval.hint': '最小 15 秒，最大 3600 秒；窗口不可见时暂停，回到前台立即刷新。',
        'settings.pricing': '单价表（JSON）',
        'settings.pricing.hint': '每百万 token 的价格。可只写要覆盖的字段：{"models":{"deepseek-flash":{"peak":{"output":9}}}}。留空 {} 用内置表。',
        'settings.pricing.apply': '应用单价表',
        'settings.pricing.reset': '恢复内置表',
        'settings.pricing.invalidJson': 'JSON 解析失败：{message}',
        'settings.pricing.error.notObject': '必须是一个 JSON 对象',
        'settings.pricing.error.models': 'models 必须是对象',
        'settings.pricing.error.model': '模型条目必须是对象：{path}',
        'settings.pricing.error.band': 'peak / offPeak 必须是对象：{path}',
        'settings.pricing.error.rate': '单价必须是 ≥ 0 的数字：{path}',
        'settings.pricing.error.aliases': 'aliases 必须是对象',
        'settings.pricing.error.alias': '别名必须指向模型名：{path}',
        'settings.pricing.error.fallback': 'fallback 必须是非空字符串',
        'settings.pricing.error.unitTokens': 'unitTokens 必须大于 0',
        'settings.resetAll': '全部恢复默认',
        'settings.resetAll.confirm': '确认恢复默认？（再点一次）',
        'settings.saved': '已保存',
        'settings.persistFailed': '无法写入本机存储，本次设置只在当前页面生效',
        'settings.diagnostics.title': '运行状态',
        'settings.diagnostics.band': '当前时段',
        'settings.diagnostics.calendar': '节假日日历',
        'settings.diagnostics.balance': '余额读取',
        'settings.diagnostics.balanceAt': '{time}',
        'settings.diagnostics.none': '尚未读取',
        'settings.diagnostics.pricing': '单价表',
        'settings.diagnostics.pricingBuiltin': '内置 {count} 个模型 · 回退 {fallback}',
        'settings.diagnostics.pricingCustom': '自定义 {count} 个模型 · 回退 {fallback}',
        'settings.diagnostics.version': '插件版本',
        'calendar.status.idle': '未开始',
        'calendar.status.cache': '本地缓存',
        'calendar.status.fetched': '已在线更新',
        'calendar.status.offline': '离线（内置表）',
        'calendar.status.disabled': '已关闭',
        'calendar.status.error': '更新失败（内置表）',
      },
      en: {
        'cost.tooltip.title': 'Estimated cost ({model})',
        'cost.tooltip.band.peak': 'Priced at the peak-hour rate',
        'cost.tooltip.band.offPeak': 'Priced at the off-peak rate',
        'cost.tooltip.cacheMiss': 'Input (cache miss) {tokens} tok × {price}/M',
        'cost.tooltip.cacheRead': 'Input (cache hit) {tokens} tok × {price}/M',
        'cost.tooltip.output': 'Output {tokens} tok × {price}/M',
        'cost.tooltip.cacheWrite': 'includes {tokens} tok of cache writes, billed as cache misses',
        'cost.tooltip.total': 'Total {amount}',
        'cost.tooltip.note': 'Estimated from this session’s token projection at the current model’s rate; the platform invoice is authoritative',
        'cost.aria': 'Estimated cost for this session {amount}',
        'balance.label': 'Balance',
        'balance.loading': 'loading',
        'balance.failed': 'unavailable',
        'balance.unknown': '—',
        'balance.aria': 'Account balance {amount}',
        'topUp': 'Top up',
        'topUp.aria': 'Top up on the DeepSeek platform',
        'tooltip.recharge': 'Topped-up balance: {amount}',
        'tooltip.bonus': 'Granted balance: {amount}',
        'tooltip.failed': 'The balance could not be read; it retries automatically',
        'tooltip.empty': 'The platform returned no wallet balance',
        'tooltip.hint': 'Top up opens the platform in your browser',
        'band.peak': 'Peak',
        'band.offPeak': 'Off-peak',
        'band.peak.tip': 'Peak hours: weekdays 09:00–12:00 and 14:00–18:00 Beijing time, excluding Chinese statutory holidays. Token prices are 2× the off-peak rate.',
        'band.offPeak.tip': 'Off-peak: everything outside peak hours, including all weekend days and Chinese statutory holidays. Token prices are half the peak rate.',
        'settings.tab': 'Billing HUD',
        'settings.heading': 'Billing HUD',
        'settings.intro': 'These settings live in this browser (localStorage). They change your own interface only and are never synced anywhere.',
        'settings.showCost': 'Show the session cost under the composer',
        'settings.showCost.hint': 'Estimated from this session’s token projection at the current model rate; hover for the breakdown.',
        'settings.showBalance': 'Show the account balance in the sidebar',
        'settings.showBalance.hint': 'Reads the balance of the account signed in on this machine. Turning it off stops every account request.',
        'settings.fetchHolidays': 'Fetch Chinese statutory holidays yearly',
        'settings.fetchHolidays.hint': 'When off, only the built-in 2026 ranges decide peak and off-peak.',
        'settings.bandMode': 'Price band',
        'settings.bandMode.hint': 'Automatic follows Beijing time and statutory holidays. A pinned band affects the cost readout only, for reconciliation or screenshots.',
        'settings.bandMode.auto': 'Automatic (Beijing time + holidays)',
        'settings.bandMode.peak': 'Pin peak',
        'settings.bandMode.offPeak': 'Pin off-peak',
        'settings.currency': 'Currency symbol',
        'settings.currency.hint': 'Shown by the cost readout, up to 4 characters, for example ¥, $, or CNY.',
        'settings.interval': 'Balance refresh interval (seconds)',
        'settings.interval.hint': 'Between 15 and 3600 seconds. Polling pauses while the window is hidden and resumes on return.',
        'settings.pricing': 'Price table (JSON)',
        'settings.pricing.hint': 'Prices per million tokens. Override only the fields you need: {"models":{"deepseek-flash":{"peak":{"output":9}}}}. Enter {} to use the built-in table.',
        'settings.pricing.apply': 'Apply price table',
        'settings.pricing.reset': 'Reset to built-in',
        'settings.pricing.invalidJson': 'The JSON could not be parsed: {message}',
        'settings.pricing.error.notObject': 'The value must be a JSON object',
        'settings.pricing.error.models': 'models must be an object',
        'settings.pricing.error.model': 'A model entry must be an object: {path}',
        'settings.pricing.error.band': 'peak / offPeak must be objects: {path}',
        'settings.pricing.error.rate': 'A rate must be a number ≥ 0: {path}',
        'settings.pricing.error.aliases': 'aliases must be an object',
        'settings.pricing.error.alias': 'An alias must name a model: {path}',
        'settings.pricing.error.fallback': 'fallback must be a non-empty string',
        'settings.pricing.error.unitTokens': 'unitTokens must be greater than 0',
        'settings.resetAll': 'Reset everything',
        'settings.resetAll.confirm': 'Reset everything? Click again',
        'settings.saved': 'Saved',
        'settings.persistFailed': 'This browser refused storage, so the change applies to this page only',
        'settings.diagnostics.title': 'Runtime status',
        'settings.diagnostics.band': 'Current band',
        'settings.diagnostics.calendar': 'Holiday calendar',
        'settings.diagnostics.balance': 'Balance read',
        'settings.diagnostics.balanceAt': '{time}',
        'settings.diagnostics.none': 'not read yet',
        'settings.diagnostics.pricing': 'Price table',
        'settings.diagnostics.pricingBuiltin': '{count} built-in models · fallback {fallback}',
        'settings.diagnostics.pricingCustom': '{count} overridden models · fallback {fallback}',
        'settings.diagnostics.version': 'Plugin version',
        'calendar.status.idle': 'not started',
        'calendar.status.cache': 'local cache',
        'calendar.status.fetched': 'updated online',
        'calendar.status.offline': 'offline (built-in table)',
        'calendar.status.disabled': 'turned off',
        'calendar.status.error': 'update failed (built-in table)',
      },
    }

    const plugin = {
      // The account namespace is a remote proxy: `remote.account` is injected
      // explicitly because that dotted entry is what authorizes the calls. The
      // cost readout itself needs none of this, but the row is worth the gate —
      // every Web and Desktop build provides the account remote.
      inject: ['slots', 'locale', 'remote', 'remote.account'],

      apply(ctx) {
        // Constructing the service registers it on this plugin's fiber; cordis
        // removes it when the bundle unloads, which is what makes
        // `ctx.get('priceBand')` an honest availability check.
        const calendar = new PriceBandService(ctx)
        const calendarStore = createStore(calendar.getSnapshot())
        calendar.onStatus = (snapshot) => calendarStore.set(snapshot)

        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'billing-hud: dictionaries')
        const translate = ctx.locale.bind(NS)
        const activeLocale = () => {
          try {
            const snapshot = ctx.locale.getSnapshot()
            const active = isPlainObject(snapshot) ? snapshot.active : undefined
            return typeof active === 'string' && active !== '' ? active : undefined
          } catch {
            return undefined
          }
        }

        /** One band, from the shared calendar, with the readout's optional pin. */
        const bandWithPin = (now, settings) => {
          const mode = isPlainObject(settings) && BAND_MODES.includes(settings.bandMode)
            ? settings.bandMode
            : settingsStore.getSnapshot().bandMode
          if (mode === 'peak' || mode === 'offPeak') return mode
          const service = ctx.get(SERVICE_NAME)
          if (service !== undefined && service !== null && typeof service.resolveBand === 'function') {
            try {
              return service.resolveBand(now)
            } catch {
              /* fall through to the calendar this module owns */
            }
          }
          return calendar.resolveBand(now)
        }

        /** The sidebar row shows the calendar's own answer, without the pin. */
        const bandWithoutPin = (now) => calendar.resolveBand(now)

        // A band transition and the clock must agree, so one scheduler wakes at
        // the next boundary (capped, because a long weekend is a long sleep).
        const clockStore = createStore(Date.now())
        ctx.effect(() => {
          let timer = 0
          const arm = () => {
            clearTimeout(timer)
            const now = Date.now()
            const delay = clamp(msUntilBandChange(now, (date) => calendar.isHoliday(date)), 1000, 6 * HOUR_MS)
            timer = setTimeout(() => {
              clockStore.set(Date.now())
              arm()
            }, delay + 200)
          }
          const onVisible = () => {
            if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
              clockStore.set(Date.now())
              arm()
            }
          }
          arm()
          if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
          return () => {
            clearTimeout(timer)
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
          }
        }, 'billing-hud: band clock')

        const balance = createBalanceReader(ctx)
        ctx.effect(() => () => balance.dispose(), 'billing-hud: balance reader')

        // Settings changed in another tab (or by another window) apply here too.
        ctx.effect(() => {
          const onStorage = (event) => {
            if (event.key !== null && event.key !== SETTINGS_KEY) return
            const stored = storageReadJson(SETTINGS_KEY)
            if (stored === null) return
            settingsStore.set(normalizeSettings(stored))
          }
          window.addEventListener('storage', onStorage)
          return () => window.removeEventListener('storage', onStorage)
        }, 'billing-hud: cross-tab settings')

        // Support surface: read-only, versioned, and cheap to inspect.
        ctx.effect(() => {
          if (typeof window === 'undefined') return () => {}
          // Diagnostic keys written by the 1.2.0 verification build; removed
          // once so an upgraded browser carries no debug breadcrumbs.
          storageRemove('dsh.billing-hud.probe')
          storageRemove('dsh.billing-hud.probe2')
          window.__DSH_BILLING_HUD__ = {
            version: VERSION,
            getSettings: () => settingsStore.getSnapshot(),
            getCalendar: () => calendar.getSnapshot(),
            getBand: () => bandWithoutPin(Date.now()),
          }
          return () => {
            delete window.__DSH_BILLING_HUD__
          }
        }, 'billing-hud: diagnostics')

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'cost',
          order: 2,
          locale: NS,
          inject: () => ({
            hooks: { clock: clockStore },
            translate,
            bandOf: bandWithPin,
            localeOf: activeLocale,
          }),
        }, guarded('composer cost readout', CostReadout)))

        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'account-balance',
          locale: NS,
          inject: () => ({
            hooks: { balance: balance.store, clock: clockStore },
            translate,
            bandOf: bandWithoutPin,
            localeOf: activeLocale,
          }),
        }, guarded('sidebar balance row', AccountBalance)))

        ctx.slots.inject('settings.plugins.tab', () => ctx.slots.register({
          name: 'settings.plugins.tab',
          id: 'billing-hud',
          order: 40,
          locale: NS,
          label: () => translate('settings.tab'),
          inject: () => ({
            hooks: { balance: balance.store, calendar: calendarStore, clock: clockStore },
            translate,
            bandOf: bandWithPin,
            localeOf: activeLocale,
          }),
        }, guarded('billing settings page', BillingHudSettings)))
      },
    }

    // Offline test surface: not a public API, not enumerable, and the only
    // reason the pure layers can be exercised without a browser.
    Object.defineProperty(plugin, '__internals', {
      value: Object.freeze({
        VERSION,
        SETTINGS_KEY,
        SETTINGS_KEY_V1,
        DICTIONARIES,
        DEFAULT_SETTINGS,
        BUILTIN_PRICING,
        BASE_PRICING,
        PRICING_ERROR_CODES,
        STATUS_LABEL_KEYS,
        REFRESH_FLOOR_SECONDS,
        REFRESH_CEILING_SECONDS,
        beijingClock,
        bandAt,
        msUntilBandChange,
        expandSpans,
        parseHolidayDays,
        mergePricing,
        mergeRates,
        validatePricingOverride,
        priceFor,
        priceUsage,
        pricingOf,
        formatCost,
        formatAmount,
        symbolOf,
        sumWallets,
        joinWallets,
        normalizeSettings,
        readSettings,
        writeSettings,
        resetSettings,
        settingsStore,
        createStore,
      }),
      enumerable: false,
      writable: false,
    })

    return plugin
  },
})