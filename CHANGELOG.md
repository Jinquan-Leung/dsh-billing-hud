# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.0] — 2026-12-01

Refactor for maintainability and delivery quality: one band implementation, a
versioned settings store, an offline test suite, and a plugin detail page. The
user-visible surfaces and every setting keep their place; the stored settings
from 1.1.x migrate automatically.

### Added

- Read-only runtime status on the settings page (current band, calendar state and
  years, last balance read, effective price table, plugin version).
- `window.__DSH_BILLING_HUD__` diagnostics object, plus a
  `window.__DSH_BILLING_HUD_DEBUG__` transition log for support.
- Offline test suite (`npm test`, 33 checks) covering the band schedule, holiday
  parsing, price merging and validation, wallet formatting, settings migration,
  and dictionary completeness.
- Plugin detail page (`docs/DETAIL.md`, `docs/DETAIL.zh.md`, `docs/preview.svg`)
  and localized `meta.detail` entries.
- `engines.dsh` compatibility declaration and `npm run check`.
- Cache-write line in the cost tooltip when a session wrote to the prompt cache.

### Changed

- The peak/off-peak decision now has exactly one implementation (`bandAt`) for
  the service, the fallback, the ticker, and both readouts. The Beijing clock is
  computed with fixed UTC+8 arithmetic instead of formatting an instant on every
  render.
- Both readouts re-render at the next band boundary (and on window return)
  instead of waiting for an unrelated state change, so the dot and the pill flip
  at 09:00 / 12:00 / 14:00 / 18:00 and at holiday boundaries.
- Account polling backs off after a failure (30 s → 5 min), pauses while the
  window is hidden, and refreshes on focus and on settings changes.
- Each readout and the settings page sit behind an error boundary: a render
  failure hides that surface and logs once instead of reaching the host tree.
- Settings use a versioned key (`…settings.v2`) with one-time migration from the
  v1 key, cross-tab synchronization, and no notification for no-op writes.
- Every visible string is translated through the host locale service; number
  grouping follows the active UI language.
- Number and currency fields commit on blur or Enter, so an intermediate value
  cannot rewrite the field while it is being edited.
- The account reader goes through the injected `remote.account` namespace, which
  is what authorizes the nested calls; the cost readout and the calendar remain
  independent of it.

### Fixed

- A partial price override such as `{ "peak": { "output": 9 } }` no longer wipes
  the cache-hit and cache-miss rates it does not mention.
- An impossible date (`2026-13-40`) is rejected instead of entering the holiday
  calendar.
- Wallet totals no longer carry floating-point noise (`10.10 + 0.20` displays and
  reports as `10.3`).
- The band readouts no longer stay stale across a price-band boundary.
- Polling no longer stops when a focus-triggered read overlaps the timer.
- Unrelated settings changes no longer trigger a holiday-calendar refresh.

### Removed

- The duplicated weekday/hour fallback computation; the local approximation now
  calls the same `bandAt` as every other consumer.

## [1.1.1] — 2026-11-21

### Changed

- Reverted 1.1.0: the two display switches live in the plugin's own settings tab
  only, not in Settings → General.

## [1.1.0] — 2026-11-21

### Added

- Surfaced both display switches in Settings → General (reverted in 1.1.1).

## [1.0.0] — 2026-11-21

### Added

- First release: the `priceBand` client service (built-in 2026 holiday table,
  yearly refresh from a holiday-cn mirror, 24 h cache), the composer cost
  readout, the sidebar balance row with a top-up action, and the settings page
  with display switches, band pinning, currency, refresh interval, and a sparse
  price table.