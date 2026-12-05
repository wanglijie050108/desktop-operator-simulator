import type { ShoppingSiteConfig } from "../config.js";
import {
  PlaywrightShoppingPageDriver,
  type PlaywrightShoppingPageDriverOptions,
  type ShoppingPageDriver,
} from "./shopping-page-driver.js";
import { PlaywrightProductSearchAdapter } from "./shopping-playwright-adapter.js";
import { getShoppingSiteProfile } from "./shopping-site-profile.js";

export type ShoppingPageDriverFactory = (
  options: PlaywrightShoppingPageDriverOptions,
) => ShoppingPageDriver;

/**
 * Builds the real Playwright shopping adapter from validated server configuration.
 *
 * Kept separate from `server.ts` so configuration-to-adapter wiring can be unit-tested
 * without launching Chromium.
 */
export function createShoppingProductAdapter(
  config: ShoppingSiteConfig,
  driverFactory: ShoppingPageDriverFactory = (options) => new PlaywrightShoppingPageDriver(options),
): PlaywrightProductSearchAdapter {
  const profile = getShoppingSiteProfile(config.site);
  const driver = driverFactory({
    bypassProxy: config.bypassProxy,
    headless: config.headless,
    profileDir: config.profileDir,
    site: config.site,
  });
  return new PlaywrightProductSearchAdapter({
    adapterVersion: config.adapterVersion,
    driver,
    entryUrl: config.url,
    maxCandidates: config.maxCandidates,
    site: config.site,
    source: profile.source,
    timeoutMs: config.timeoutMs,
  });
}
