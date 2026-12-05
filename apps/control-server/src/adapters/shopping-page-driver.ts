import { chromium } from "playwright";

import { AdapterError } from "./adapter-error.js";
import {
  getShoppingSiteProfile,
  parseShoppingPrice,
  type RawShoppingCard,
  type ShoppingSiteId,
  type ShoppingSiteProfile,
} from "./shopping-site-profile.js";

/**
 * Narrow Playwright browser surface for deterministic shopping-site searches.
 *
 * Kept locator-only (no `page.evaluate`) so every branch can be unit-tested with a fake page
 * and no workflow ever touches Playwright types.
 */

export type ShoppingPageBlockingState = "LOGIN_REQUIRED" | "CAPTCHA_REQUIRED" | null;

export interface ShoppingPageState {
  cardCount: number;
  hasCaptcha: boolean;
  hasLogin: boolean;
  hasNoResult: boolean;
  hasSearchInput: boolean;
  url: string;
}

export interface ShoppingPageLocator {
  click(options?: { timeout?: number }): Promise<void>;
  count(): Promise<number>;
  fill(value: string): Promise<void>;
  first(): ShoppingPageLocator;
  getAttribute(name: string, options?: { timeout?: number }): Promise<string | null>;
  innerText(options?: { timeout?: number }): Promise<string>;
  isVisible(): Promise<boolean>;
  locator(selector: string): ShoppingPageLocator;
  nth(index: number): ShoppingPageLocator;
  scrollIntoViewIfNeeded(options?: { timeout?: number }): Promise<void>;
  waitFor(options: { state: "visible"; timeout?: number }): Promise<void>;
}

export interface ShoppingPageLike {
  close(): Promise<void>;
  getByText(value: string | RegExp): ShoppingPageLocator;
  goto(
    url: string,
    options?: { timeout?: number; waitUntil?: "domcontentloaded" },
  ): Promise<unknown>;
  isClosed(): boolean;
  locator(selector: string): ShoppingPageLocator;
  setDefaultTimeout(timeout: number): void;
  url(): string;
}

export interface ShoppingBrowserContextLike {
  close(): Promise<void>;
  newPage(): Promise<ShoppingPageLike>;
  pages(): ShoppingPageLike[];
}

export interface ShoppingBrowserLauncher {
  launchPersistentContext(
    profileDir: string,
    options: {
      args: string[];
      headless: boolean;
      locale: string;
      userAgent: string;
      viewport: { height: number; width: number };
    },
  ): Promise<ShoppingBrowserContextLike>;
}

export interface ShoppingPageDriver {
  close(): Promise<void>;
  describeState?(): Promise<ShoppingPageState | undefined>;
  detectBlockingState(): Promise<ShoppingPageBlockingState>;
  extractCards(maxCandidates: number, signal: AbortSignal): Promise<RawShoppingCard[]>;
  hasNoResultNotice(): Promise<boolean>;
  open(url: string): Promise<void>;
  search(query: string, timeoutMs: number, signal: AbortSignal): Promise<void>;
}

export interface PlaywrightShoppingPageDriverOptions {
  bypassProxy?: boolean;
  headless?: boolean;
  hydrateDelayMs?: number;
  launcher?: ShoppingBrowserLauncher;
  navigationTimeoutMs?: number;
  now?: () => number;
  pollIntervalMs?: number;
  profileDir: string;
  sameUrlSettleMs?: number;
  site: ShoppingSiteId;
  sleep?: (milliseconds: number) => Promise<void>;
  viewport?: { height: number; width: number };
}

const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 200;
const DEFAULT_HYDRATE_DELAY_MS = 350;
const DEFAULT_SAME_URL_SETTLE_MS = 1_500;
const HYDRATE_SCROLL_INDICES = [0, 8, 16, 24] as const;
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const defaultLauncher: ShoppingBrowserLauncher = {
  async launchPersistentContext(profileDir, options) {
    return chromium.launchPersistentContext(profileDir, options);
  },
};

export class PlaywrightShoppingPageDriver implements ShoppingPageDriver {
  private readonly bypassProxy: boolean;
  private readonly headless: boolean;
  private readonly hydrateDelayMs: number;
  private readonly launcher: ShoppingBrowserLauncher;
  private readonly navigationTimeoutMs: number;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly profile: ShoppingSiteProfile;
  private readonly sameUrlSettleMs: number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly viewport: { height: number; width: number };
  private context: ShoppingBrowserContextLike | undefined;
  private page: ShoppingPageLike | undefined;

  public constructor(private readonly options: PlaywrightShoppingPageDriverOptions) {
    if (options.profileDir.trim().length === 0) {
      throw new Error("Shopping profile directory must not be empty");
    }
    this.bypassProxy = options.bypassProxy ?? true;
    this.headless = options.headless ?? true;
    this.hydrateDelayMs = options.hydrateDelayMs ?? DEFAULT_HYDRATE_DELAY_MS;
    this.launcher = options.launcher ?? defaultLauncher;
    this.navigationTimeoutMs = options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.profile = getShoppingSiteProfile(options.site);
    this.sameUrlSettleMs = options.sameUrlSettleMs ?? DEFAULT_SAME_URL_SETTLE_MS;
    this.sleep =
      options.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.viewport = options.viewport ?? { height: 900, width: 1440 };

    if (
      this.navigationTimeoutMs < 1 ||
      this.pollIntervalMs < 1 ||
      this.hydrateDelayMs < 0 ||
      this.sameUrlSettleMs < 0
    ) {
      throw new Error("Shopping driver timing values must be valid");
    }
  }

  public async open(url: string): Promise<void> {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("Shopping site URL must use http or https");
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      throw new Error("Shopping site URL must not contain credentials");
    }

    const page = await this.ensurePage();
    const currentUrl = page.url();
    if (this.isReusableSameSitePage(currentUrl, parsed)) {
      const searchVisible = await this.isVisible(
        page.locator(this.profile.selectors.searchInput).first(),
      );
      if (searchVisible) {
        return;
      }
    }

    try {
      await page.goto(url, {
        timeout: this.navigationTimeoutMs,
        waitUntil: "domcontentloaded",
      });
    } catch {
      throw new AdapterError("NETWORK_ERROR", "Shopping site could not be loaded");
    }
  }

  public async detectBlockingState(): Promise<ShoppingPageBlockingState> {
    const page = this.requirePage();
    if (page.isClosed()) {
      throw new AdapterError("SITE_LAYOUT_CHANGED", "Shopping page was closed");
    }
    const currentUrl = page.url();
    if (this.profile.selectors.loginUrlPatterns.some((pattern) => pattern.test(currentUrl))) {
      return "LOGIN_REQUIRED";
    }
    if (await this.isVisible(page.locator(this.profile.selectors.loginSelector).first())) {
      return "LOGIN_REQUIRED";
    }
    if (await this.isVisible(page.locator(this.profile.selectors.captchaSelector).first())) {
      return "CAPTCHA_REQUIRED";
    }
    if (await this.isVisible(page.getByText(this.profile.selectors.captchaText).first())) {
      return "CAPTCHA_REQUIRED";
    }
    return null;
  }

  public async search(query: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
    this.assertNotAborted(signal);
    const page = this.requirePage();
    const blockingBefore = await this.detectBlockingState();
    if (blockingBefore !== null) {
      throw new AdapterError(
        blockingBefore,
        `Shopping site requires human intervention: ${blockingBefore}`,
      );
    }

    const searchInput = page.locator(this.profile.selectors.searchInput).first();
    const searchSubmit = page.locator(this.profile.selectors.searchSubmit).first();
    if (!(await this.isVisible(searchInput)) || !(await this.isVisible(searchSubmit))) {
      throw new AdapterError(
        "SITE_LAYOUT_CHANGED",
        "Shopping site search input or submit button was not found",
      );
    }

    const previousUrl = page.url();
    const cardsLocator = page.locator(this.profile.selectors.resultCard);
    const hadCardsBefore = (await this.safeCount(cardsLocator)) > 0;
    const previousFirstHref = hadCardsBefore
      ? await this.readAttribute(
          cardsLocator.first().locator(this.profile.selectors.cardTitleLink).first(),
          "href",
        )
      : null;

    try {
      await searchInput.fill(query);
      await searchSubmit.click({ timeout: 5_000 });
    } catch {
      throw new AdapterError("SITE_LAYOUT_CHANGED", "Shopping search form could not be submitted");
    }

    const submittedAt = this.now();
    const deadline = submittedAt + timeoutMs;

    while (this.now() <= deadline) {
      this.assertNotAborted(signal);
      const blocking = await this.detectBlockingState();
      if (blocking !== null) {
        throw new AdapterError(blocking, `Shopping site requires human intervention: ${blocking}`);
      }

      const currentUrl = page.url();
      const noResult = await this.hasNoResultNotice();
      const hasHydratedPrices = noResult ? false : await this.hasAnyHydratedPrice(cardsLocator);
      const urlChanged = currentUrl !== previousUrl;

      let settled: boolean;
      if (!hadCardsBefore || urlChanged) {
        settled = noResult || hasHydratedPrices;
      } else {
        const currentFirstHref = await this.readAttribute(
          cardsLocator.first().locator(this.profile.selectors.cardTitleLink).first(),
          "href",
        );
        const domChanged = currentFirstHref !== previousFirstHref;
        const elapsedSinceSubmit = this.now() - submittedAt;
        settled =
          noResult ||
          (hasHydratedPrices && (domChanged || elapsedSinceSubmit >= this.sameUrlSettleMs));
      }

      if (settled) {
        if (hasHydratedPrices && !noResult) {
          await this.hydrateLazyCards(cardsLocator, signal);
        }
        return;
      }

      if (this.now() >= deadline) {
        break;
      }
      await this.sleep(this.pollIntervalMs);
    }

    throw new AdapterError(
      "ADAPTER_TIMEOUT",
      "Shopping site results did not appear before the timeout",
    );
  }

  public async extractCards(
    maxCandidates: number,
    signal: AbortSignal,
  ): Promise<RawShoppingCard[]> {
    this.assertNotAborted(signal);
    const page = this.requirePage();
    const cardsLocator = page.locator(this.profile.selectors.resultCard);
    const total = await this.safeCount(cardsLocator);
    const count = Math.min(total, maxCandidates);
    const results: RawShoppingCard[] = [];
    const selectors = this.profile.selectors;

    for (let index = 0; index < count; index += 1) {
      this.assertNotAborted(signal);
      const card = cardsLocator.nth(index);
      const titleLink = card.locator(selectors.cardTitleLink).first();
      const fallbackLink = card.locator(selectors.cardFallbackLink).first();

      const title = await this.readInnerText(titleLink);
      const href =
        (await this.readAttribute(titleLink, "href")) ??
        (await this.readAttribute(fallbackLink, "href"));
      const sellPoint = await this.readInnerText(card.locator(selectors.cardSellPoint).first());
      const priceText = await this.readInnerText(card.locator(selectors.cardPrice).first());
      const shopName = await this.readInnerText(card.locator(selectors.cardShop).first());
      const salesText = await this.readInnerText(card.locator(selectors.cardSales).first());
      const ratingText =
        selectors.cardRating === undefined
          ? null
          : await this.readInnerText(card.locator(selectors.cardRating).first());

      results.push({
        href,
        priceText,
        ratingText,
        salesText,
        sellPoint,
        shopName,
        title,
      });
    }

    return results;
  }

  public async hasNoResultNotice(): Promise<boolean> {
    const page = this.requirePage();
    return this.isVisible(page.locator(this.profile.selectors.noResult).first());
  }

  public async describeState(): Promise<ShoppingPageState | undefined> {
    const page = this.page;
    if (page === undefined || page.isClosed()) {
      return undefined;
    }
    const url = page.url();
    const hasLogin =
      this.profile.selectors.loginUrlPatterns.some((pattern) => pattern.test(url)) ||
      (await this.isVisible(page.locator(this.profile.selectors.loginSelector).first()));
    const hasCaptcha =
      (await this.isVisible(page.locator(this.profile.selectors.captchaSelector).first())) ||
      (await this.isVisible(page.getByText(this.profile.selectors.captchaText).first()));
    const hasSearchInput = await this.isVisible(
      page.locator(this.profile.selectors.searchInput).first(),
    );
    const hasNoResult = await this.isVisible(page.locator(this.profile.selectors.noResult).first());
    const cardCount = await this.safeCount(page.locator(this.profile.selectors.resultCard));
    return {
      cardCount,
      hasCaptcha,
      hasLogin,
      hasNoResult,
      hasSearchInput,
      url,
    };
  }

  public async close(): Promise<void> {
    const context = this.context;
    this.context = undefined;
    this.page = undefined;
    if (context !== undefined) {
      await context.close().catch(() => undefined);
    }
  }

  private async hasAnyHydratedPrice(cardsLocator: ShoppingPageLocator): Promise<boolean> {
    const count = await this.safeCount(cardsLocator);
    const probeLimit = Math.min(count, 5);
    for (let index = 0; index < probeLimit; index += 1) {
      const priceText = await this.readInnerText(
        cardsLocator.nth(index).locator(this.profile.selectors.cardPrice).first(),
      );
      if (parseShoppingPrice(priceText) !== null) {
        return true;
      }
    }
    return false;
  }

  private async hydrateLazyCards(
    cardsLocator: ShoppingPageLocator,
    signal: AbortSignal,
  ): Promise<void> {
    const count = await this.safeCount(cardsLocator);
    if (count === 0) {
      return;
    }
    for (const index of HYDRATE_SCROLL_INDICES) {
      this.assertNotAborted(signal);
      if (index >= count) {
        break;
      }
      try {
        await cardsLocator.nth(index).scrollIntoViewIfNeeded({ timeout: 2_000 });
      } catch {
        // Ignore transient scroll failures; remaining hydrated cards still validate cleanly.
      }
      if (this.hydrateDelayMs > 0) {
        await this.sleep(this.hydrateDelayMs);
      }
    }
  }

  private isReusableSameSitePage(currentUrl: string, target: URL): boolean {
    let current: URL;
    try {
      current = new URL(currentUrl);
    } catch {
      return false;
    }
    if (current.origin === target.origin) {
      return true;
    }
    // Suning transitions from https://www.suning.com/ to https://search.suning.com/...
    return this.rootDomain(current.hostname) === this.rootDomain(target.hostname);
  }

  private rootDomain(hostname: string): string {
    const parts = hostname
      .toLowerCase()
      .split(".")
      .filter((part) => part.length > 0);
    return parts.length >= 2 ? parts.slice(-2).join(".") : hostname.toLowerCase();
  }

  private async ensurePage(): Promise<ShoppingPageLike> {
    if (this.page !== undefined && !this.page.isClosed()) {
      return this.page;
    }

    if (this.context === undefined) {
      const args: string[] = [];
      if (this.bypassProxy) {
        args.push("--proxy-server=direct://", "--proxy-bypass-list=*");
      }
      if (!this.headless) {
        args.push("--window-position=20,20", "--window-size=1280,820");
      }
      try {
        this.context = await this.launcher.launchPersistentContext(this.options.profileDir, {
          args,
          headless: this.headless,
          locale: "zh-CN",
          userAgent: DEFAULT_USER_AGENT,
          viewport: this.viewport,
        });
      } catch {
        throw new AdapterError(
          "ADAPTER_NOT_CONFIGURED",
          "Playwright Chromium could not be launched for shopping search",
        );
      }
    }

    try {
      const pages = this.context.pages();
      const page = pages[0] ?? (await this.context.newPage());
      page.setDefaultTimeout(this.navigationTimeoutMs);
      this.page = page;
      return page;
    } catch {
      throw new AdapterError("SITE_LAYOUT_CHANGED", "Shopping page could not be opened");
    }
  }

  private requirePage(): ShoppingPageLike {
    if (this.page === undefined || this.page.isClosed()) {
      throw new AdapterError("SITE_LAYOUT_CHANGED", "Shopping page is not open");
    }
    return this.page;
  }

  private assertNotAborted(signal: AbortSignal): void {
    if (signal.aborted) {
      throw new DOMException("Shopping search was cancelled", "AbortError");
    }
  }

  private async safeCount(locator: ShoppingPageLocator): Promise<number> {
    try {
      return await locator.count();
    } catch {
      return 0;
    }
  }

  private async isVisible(locator: ShoppingPageLocator): Promise<boolean> {
    try {
      return await locator.isVisible();
    } catch {
      return false;
    }
  }

  private async readInnerText(locator: ShoppingPageLocator): Promise<string | null> {
    try {
      if ((await locator.count()) === 0) {
        return null;
      }
      return await locator.innerText({ timeout: 1_000 });
    } catch {
      return null;
    }
  }

  private async readAttribute(
    locator: ShoppingPageLocator,
    attributeName: string,
  ): Promise<string | null> {
    try {
      if ((await locator.count()) === 0) {
        return null;
      }
      return await locator.getAttribute(attributeName, { timeout: 1_000 });
    } catch {
      return null;
    }
  }
}
