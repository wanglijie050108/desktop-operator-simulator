import { AdapterError } from "./adapter-error.js";
import type {
  ProductCandidate,
  ProductExtractionResult,
  ProductSearchAdapter,
  ProductSearchAdapterRequest,
} from "./product-search-adapter.js";
import type { ShoppingPageDriver, ShoppingPageState } from "./shopping-page-driver.js";
import {
  getShoppingSiteProfile,
  normalizeRawShoppingCard,
  type ShoppingSiteId,
} from "./shopping-site-profile.js";

/**
 * Playwright-backed shopping search adapter (M3 primary path).
 *
 * Owns only the open -> search -> extract control flow and candidate normalization; DOM
 * mechanics live behind {@link ShoppingPageDriver}. Never accepts user/model URLs, never
 * bypasses login/CAPTCHA, and fails closed on missing or malformed product cards.
 */

export interface PlaywrightProductSearchAdapterOptions {
  adapterVersion?: string;
  driver: ShoppingPageDriver;
  entryUrl?: string;
  maxCandidates?: number;
  now?: () => Date;
  site: ShoppingSiteId;
  source?: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_CANDIDATES = 30;
const MAX_CANDIDATES_LIMIT = 100;

export class PlaywrightProductSearchAdapter implements ProductSearchAdapter {
  private readonly adapterVersion: string;
  private readonly driver: ShoppingPageDriver;
  private readonly entryUrl: string;
  private readonly maxCandidates: number;
  private readonly now: () => Date;
  private readonly site: ShoppingSiteId;
  private readonly source: string;
  private readonly timeoutMs: number;
  private queue: Promise<void> = Promise.resolve();

  public constructor(options: PlaywrightProductSearchAdapterOptions) {
    const profile = getShoppingSiteProfile(options.site);
    const entryUrl = options.entryUrl ?? profile.defaultEntryUrl;
    const parsed = new URL(entryUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("Shopping site URL must use http or https");
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      throw new Error("Shopping site URL must not contain credentials");
    }

    const adapterVersion = (options.adapterVersion ?? profile.defaultAdapterVersion).trim();
    const source = (options.source ?? profile.source).trim();
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;

    if (adapterVersion.length === 0 || adapterVersion.length > 100) {
      throw new Error("Shopping adapterVersion must contain between 1 and 100 characters");
    }
    if (source.length === 0 || source.length > 100) {
      throw new Error("Shopping source must contain between 1 and 100 characters");
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
      throw new Error("Shopping timeoutMs must be a positive integer");
    }
    if (
      !Number.isInteger(maxCandidates) ||
      maxCandidates < 1 ||
      maxCandidates > MAX_CANDIDATES_LIMIT
    ) {
      throw new Error("Shopping maxCandidates must be between 1 and 100");
    }

    this.adapterVersion = adapterVersion;
    this.driver = options.driver;
    this.entryUrl = entryUrl;
    this.maxCandidates = maxCandidates;
    this.now = options.now ?? (() => new Date());
    this.site = options.site;
    this.source = source;
    this.timeoutMs = timeoutMs;
  }

  public async open(request: ProductSearchAdapterRequest): Promise<void> {
    await this.runSerialized(request.signal, async () => {
      await this.driver.open(this.entryUrl);
      const blocking = await this.driver.detectBlockingState();
      if (blocking !== null) {
        throw new AdapterError(blocking, `Shopping site requires human intervention: ${blocking}`);
      }
    });
  }

  public async search(request: ProductSearchAdapterRequest): Promise<void> {
    await this.runSerialized(request.signal, async () => {
      await this.driver.search(request.query, this.timeoutMs, request.signal);
    });
  }

  public async extract(request: ProductSearchAdapterRequest): Promise<ProductExtractionResult> {
    return this.runSerialized(request.signal, async () => {
      const blocking = await this.driver.detectBlockingState();
      if (blocking !== null) {
        throw new AdapterError(blocking, `Shopping site requires human intervention: ${blocking}`);
      }

      if (await this.driver.hasNoResultNotice()) {
        return {
          adapterVersion: this.adapterVersion,
          candidates: [],
          source: this.source,
        };
      }

      const rawCards = await this.driver.extractCards(this.maxCandidates, request.signal);
      const collectedAt = this.now().toISOString();
      const uniqueByUrl = new Map<string, ProductCandidate>();
      for (const card of rawCards) {
        const candidate = normalizeRawShoppingCard(card, {
          collectedAt,
          site: this.site,
        });
        if (candidate !== null && !uniqueByUrl.has(candidate.url)) {
          uniqueByUrl.set(candidate.url, candidate);
        }
      }

      const candidates = [...uniqueByUrl.values()];
      if (candidates.length === 0) {
        throw new AdapterError(
          "SITE_LAYOUT_CHANGED",
          "Shopping site returned no valid product candidates",
        );
      }

      return {
        adapterVersion: this.adapterVersion,
        candidates,
        source: this.source,
      };
    });
  }

  public async describeState(): Promise<ShoppingPageState | undefined> {
    return await this.driver.describeState?.();
  }

  public async close(): Promise<void> {
    await this.driver.close();
  }

  private async runSerialized<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;

    try {
      if (signal.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException("Shopping search request was cancelled", "AbortError");
      }
      try {
        return await action();
      } catch (error) {
        if (error instanceof AdapterError || isCancellationOrTimeoutError(error)) {
          throw error;
        }
        throw new AdapterError("SITE_LAYOUT_CHANGED", "Shopping site interaction failed");
      }
    } finally {
      release();
    }
  }
}

function isCancellationOrTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}
