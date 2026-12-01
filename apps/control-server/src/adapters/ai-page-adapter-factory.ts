import type { AiPageConfig } from "../config.js";
import {
  PlaywrightAiPageDriver,
  type AiPageDriver,
  type PlaywrightAiPageDriverOptions,
} from "./ai-page-driver.js";
import { PlaywrightAiQuestionAdapter } from "./ai-page-playwright-adapter.js";
import type { AiQuestionAdapter } from "./ai-question-adapter.js";

export type AiPageDriverFactory = (options: PlaywrightAiPageDriverOptions) => AiPageDriver;

/**
 * Builds the real AI page adapter from validated environment configuration.
 *
 * Kept separate from `server.ts` so the wiring can be unit-tested without opening a
 * browser or binding a port. The driver factory is injectable for that purpose.
 */
export function createAiPageAdapter(
  config: AiPageConfig,
  driverFactory: AiPageDriverFactory = (options) => new PlaywrightAiPageDriver(options),
): AiQuestionAdapter {
  const driver = driverFactory({
    headless: config.headless,
    profileDir: config.profileDir,
  });
  return new PlaywrightAiQuestionAdapter({
    driver,
    pageUrl: config.url,
    source: config.adapterVersion,
    timeoutMs: config.timeoutMs,
  });
}
