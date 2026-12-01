/**
 * Host half of the billing-hud bundle.
 *
 * The plugin is browser-only: every surface lives in `client.js`, which owns the
 * shared `priceBand` calendar service, the composer cost readout, the sidebar
 * balance row, and the settings page that configures both. This file exists so
 * the Loader row activates and publishes its Client module; it deliberately
 * registers nothing, holds no configuration, and reads no credential.
 */
export function apply() {}