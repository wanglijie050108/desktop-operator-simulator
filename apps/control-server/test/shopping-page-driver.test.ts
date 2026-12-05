import { describe, expect, it } from "vitest";

import {
  PlaywrightShoppingPageDriver,
  type ShoppingBrowserContextLike,
  type ShoppingBrowserLauncher,
  type ShoppingPageLike,
  type ShoppingPageLocator,
} from "../src/adapters/shopping-page-driver.js";
import { getShoppingSiteProfile } from "../src/adapters/shopping-site-profile.js";

const SUNING_SELECTORS = getShoppingSiteProfile("suning").selectors;

class FakeShoppingLocator implements ShoppingPageLocator {
  public attributes = new Map<string, string | null>();
  public children = new Map<string, FakeShoppingLocator>();
  public clickError: Error | undefined;
  public clicked = false;
  public countValue = 1;
  public filled: string | null = null;
  public innerTextError: Error | undefined;
  public items: FakeShoppingLocator[] = [];
  public onClick: (() => void) | undefined;
  public scrollCalls = 0;
  public scrollError: Error | undefined;
  public text = "";
  public visible = true;

  public first(): ShoppingPageLocator {
    return this.items[0] ?? this;
  }

  public nth(index: number): ShoppingPageLocator {
    return this.items[index] ?? this;
  }

  public locator(selector: string): ShoppingPageLocator {
    let child = this.children.get(selector);
    if (child === undefined) {
      child = new FakeShoppingLocator();
      child.countValue = 0;
      child.visible = false;
      this.children.set(selector, child);
    }
    return child;
  }

  public count(): Promise<number> {
    return Promise.resolve(this.items.length > 0 ? this.items.length : this.countValue);
  }

  public fill(value: string): Promise<void> {
    this.filled = value;
    return Promise.resolve();
  }

  public click(): Promise<void> {
    if (this.clickError !== undefined) {
      return Promise.reject(this.clickError);
    }
    this.clicked = true;
    this.onClick?.();
    return Promise.resolve();
  }

  public getAttribute(name: string): Promise<string | null> {
    return Promise.resolve(this.attributes.get(name) ?? null);
  }

  public innerText(): Promise<string> {
    if (this.innerTextError !== undefined) {
      return Promise.reject(this.innerTextError);
    }
    return Promise.resolve(this.text);
  }

  public isVisible(): Promise<boolean> {
    return Promise.resolve(this.visible);
  }

  public scrollIntoViewIfNeeded(): Promise<void> {
    if (this.scrollError !== undefined) {
      return Promise.reject(this.scrollError);
    }
    this.scrollCalls += 1;
    return Promise.resolve();
  }

  public waitFor(): Promise<void> {
    return Promise.resolve();
  }
}

function makeCardLocator(spec: {
  fallbackHref?: string;
  href?: string;
  price?: string;
  sales?: string;
  sellPoint?: string;
  shop?: string;
  title?: string;
}): FakeShoppingLocator {
  const card = new FakeShoppingLocator();
  const titleLink = new FakeShoppingLocator();
  if (spec.title !== undefined) {
    titleLink.text = spec.title;
  } else {
    titleLink.countValue = 0;
  }
  if (spec.href !== undefined) {
    titleLink.attributes.set("href", spec.href);
  }
  card.children.set(SUNING_SELECTORS.cardTitleLink, titleLink);

  if (spec.fallbackHref !== undefined) {
    const fallback = new FakeShoppingLocator();
    fallback.attributes.set("href", spec.fallbackHref);
    card.children.set(SUNING_SELECTORS.cardFallbackLink, fallback);
  }

  if (spec.sellPoint !== undefined) {
    const sp = new FakeShoppingLocator();
    sp.text = spec.sellPoint;
    card.children.set(SUNING_SELECTORS.cardSellPoint, sp);
  }

  if (spec.price !== undefined) {
    const price = new FakeShoppingLocator();
    price.text = spec.price;
    card.children.set(SUNING_SELECTORS.cardPrice, price);
  }

  if (spec.shop !== undefined) {
    const shop = new FakeShoppingLocator();
    shop.text = spec.shop;
    card.children.set(SUNING_SELECTORS.cardShop, shop);
  }

  if (spec.sales !== undefined) {
    const sales = new FakeShoppingLocator();
    sales.text = spec.sales;
    card.children.set(SUNING_SELECTORS.cardSales, sales);
  }

  return card;
}

class FakeShoppingPage implements ShoppingPageLike {
  public captcha = new FakeShoppingLocator();
  public captchaText = new FakeShoppingLocator();
  public cards = new FakeShoppingLocator();
  public closed = false;
  public closeCalls = 0;
  public defaultTimeout: number | null = null;
  public gotoCalls = 0;
  public gotoError: Error | undefined;
  public gotoUrl: string | null = null;
  public login = new FakeShoppingLocator();
  public noResult = new FakeShoppingLocator();
  public pricedCards = new FakeShoppingLocator();
  public searchInput = new FakeShoppingLocator();
  public searchSubmit = new FakeShoppingLocator();
  public urlValue = "about:blank";
  private readonly locators = new Map<string, FakeShoppingLocator>();

  public constructor() {
    this.locators.set(SUNING_SELECTORS.searchInput, this.searchInput);
    this.locators.set(SUNING_SELECTORS.searchSubmit, this.searchSubmit);
    this.locators.set(SUNING_SELECTORS.resultCard, this.cards);
    this.locators.set(
      `${SUNING_SELECTORS.resultCard} ${SUNING_SELECTORS.cardPrice}`,
      this.pricedCards,
    );
    this.locators.set(SUNING_SELECTORS.noResult, this.noResult);
    this.locators.set(SUNING_SELECTORS.loginSelector, this.login);
    this.locators.set(SUNING_SELECTORS.captchaSelector, this.captcha);
    this.cards.countValue = 0;
    this.pricedCards.countValue = 0;
    this.noResult.visible = false;
    this.login.visible = false;
    this.captcha.visible = false;
    this.captchaText.visible = false;
  }

  public locator(selector: string): ShoppingPageLocator {
    return this.locators.get(selector) ?? new FakeShoppingLocator();
  }

  public getByText(): ShoppingPageLocator {
    return this.captchaText;
  }

  public goto(url: string): Promise<unknown> {
    this.gotoCalls += 1;
    if (this.gotoError !== undefined) {
      return Promise.reject(this.gotoError);
    }
    this.gotoUrl = url;
    this.urlValue = url;
    return Promise.resolve(null);
  }

  public isClosed(): boolean {
    return this.closed;
  }

  public setDefaultTimeout(timeout: number): void {
    this.defaultTimeout = timeout;
  }

  public url(): string {
    return this.urlValue;
  }

  public close(): Promise<void> {
    this.closeCalls += 1;
    this.closed = true;
    return Promise.resolve();
  }
}

class FakeShoppingContext implements ShoppingBrowserContextLike {
  public closeCalls = 0;
  public page = new FakeShoppingPage();

  public pages(): ShoppingPageLike[] {
    return [this.page];
  }

  public newPage(): Promise<ShoppingPageLike> {
    return Promise.resolve(this.page);
  }

  public close(): Promise<void> {
    this.closeCalls += 1;
    return Promise.resolve();
  }
}

class FakeShoppingLauncher implements ShoppingBrowserLauncher {
  public calls = 0;
  public capturedOptions:
    Parameters<ShoppingBrowserLauncher["launchPersistentContext"]>[1] | undefined;
  public context = new FakeShoppingContext();
  public launchError: Error | undefined;

  public launchPersistentContext(
    _profileDir: string,
    options: Parameters<ShoppingBrowserLauncher["launchPersistentContext"]>[1],
  ): Promise<ShoppingBrowserContextLike> {
    this.calls += 1;
    this.capturedOptions = options;
    if (this.launchError !== undefined) {
      return Promise.reject(this.launchError);
    }
    return Promise.resolve(this.context);
  }
}

function makeDriver(
  launcher: FakeShoppingLauncher,
  overrides: {
    bypassProxy?: boolean;
    headless?: boolean;
    hydrateDelayMs?: number;
    navigationTimeoutMs?: number;
    now?: () => number;
    pollIntervalMs?: number;
    sameUrlSettleMs?: number;
    sleep?: (milliseconds: number) => Promise<void>;
  } = {},
): PlaywrightShoppingPageDriver {
  return new PlaywrightShoppingPageDriver({
    hydrateDelayMs: overrides.hydrateDelayMs ?? 0,
    launcher,
    navigationTimeoutMs: overrides.navigationTimeoutMs ?? 1_000,
    pollIntervalMs: overrides.pollIntervalMs ?? 1,
    profileDir: "data/test-shopping-profile",
    sameUrlSettleMs: overrides.sameUrlSettleMs ?? 1,
    site: "suning",
    ...(overrides.bypassProxy === undefined ? {} : { bypassProxy: overrides.bypassProxy }),
    ...(overrides.headless === undefined ? {} : { headless: overrides.headless }),
    ...(overrides.now === undefined ? {} : { now: overrides.now }),
    ...(overrides.sleep === undefined ? {} : { sleep: overrides.sleep }),
  });
}

describe("PlaywrightShoppingPageDriver", () => {
  it("opens the entry page with proxy bypass args by default and reuses same-site pages", async () => {
    const launcher = new FakeShoppingLauncher();
    const driver = makeDriver(launcher);

    await driver.open("https://www.suning.com/");
    expect(launcher.calls).toBe(1);
    expect(launcher.capturedOptions?.args).toContain("--proxy-server=direct://");
    expect(launcher.capturedOptions?.headless).toBe(true);
    expect(launcher.context.page.gotoCalls).toBe(1);

    launcher.context.page.urlValue = "https://search.suning.com/%E9%BC%A0%E6%A0%87/";
    await driver.open("https://www.suning.com/");
    expect(launcher.context.page.gotoCalls).toBe(1);
  });

  it("passes visible window position flags when headless is false", async () => {
    const launcher = new FakeShoppingLauncher();
    const driver = makeDriver(launcher, { bypassProxy: false, headless: false });

    await driver.open("https://www.suning.com/");

    expect(launcher.capturedOptions?.headless).toBe(false);
    expect(launcher.capturedOptions?.args).toStrictEqual([
      "--window-position=20,20",
      "--window-size=1280,820",
    ]);
  });

  it("maps navigation failures and launcher failures to stable adapter error codes", async () => {
    const launcher = new FakeShoppingLauncher();
    launcher.context.page.gotoError = new Error("connection reset");
    await expect(makeDriver(launcher).open("https://www.suning.com/")).rejects.toMatchObject({
      code: "NETWORK_ERROR",
    });

    const failingLauncher = new FakeShoppingLauncher();
    failingLauncher.launchError = new Error("missing browser");
    await expect(makeDriver(failingLauncher).open("https://www.suning.com/")).rejects.toMatchObject(
      {
        code: "ADAPTER_NOT_CONFIGURED",
      },
    );
  });

  it("detects login URLs, login inputs, captcha selectors, and captcha text", async () => {
    const launcher = new FakeShoppingLauncher();
    const driver = makeDriver(launcher);
    await driver.open("https://www.suning.com/");
    const page = launcher.context.page;

    expect(await driver.detectBlockingState()).toBeNull();
    page.urlValue = "https://passport.suning.com/ids/login";
    expect(await driver.detectBlockingState()).toBe("LOGIN_REQUIRED");

    page.urlValue = "https://www.suning.com/";
    page.login.visible = true;
    expect(await driver.detectBlockingState()).toBe("LOGIN_REQUIRED");

    page.login.visible = false;
    page.captcha.visible = true;
    expect(await driver.detectBlockingState()).toBe("CAPTCHA_REQUIRED");

    page.captcha.visible = false;
    page.captchaText.visible = true;
    expect(await driver.detectBlockingState()).toBe("CAPTCHA_REQUIRED");
  });

  it("submits search queries, hydrates lazy cards, and extracts structured raw cards", async () => {
    const launcher = new FakeShoppingLauncher();
    const driver = makeDriver(launcher);
    await driver.open("https://www.suning.com/");
    const page = launcher.context.page;

    const card1 = makeCardLocator({
      href: "//product.suning.com/0000000000/12345.html",
      price: "¥199.00",
      sales: "100+评价",
      sellPoint: "静音双模",
      shop: "苏宁自营",
      title: "无线鼠标 A 静音双模",
    });
    const card2 = makeCardLocator({
      fallbackHref: "//product.suning.com/0000000000/67890.html",
      price: "¥89.00",
      title: "无线鼠标 B",
    });
    page.searchSubmit.onClick = () => {
      page.urlValue = "https://search.suning.com/%E6%97%A0%E7%BA%BF%E9%BC%A0%E6%A0%87/";
      page.cards.items = [card1, card2];
      page.pricedCards.countValue = 2;
    };

    await driver.search("无线鼠标", 1_000, new AbortController().signal);
    const extracted = await driver.extractCards(10, new AbortController().signal);

    expect(page.searchInput.filled).toBe("无线鼠标");
    expect(page.searchSubmit.clicked).toBe(true);
    expect(card1.scrollCalls).toBe(1);
    expect(extracted).toStrictEqual([
      {
        href: "//product.suning.com/0000000000/12345.html",
        priceText: "¥199.00",
        ratingText: null,
        salesText: "100+评价",
        sellPoint: "静音双模",
        shopName: "苏宁自营",
        title: "无线鼠标 A 静音双模",
      },
      {
        href: "//product.suning.com/0000000000/67890.html",
        priceText: "¥89.00",
        ratingText: null,
        salesText: null,
        sellPoint: null,
        shopName: null,
        title: "无线鼠标 B",
      },
    ]);
  });

  it("handles consecutive searches, no-result notices, timeouts, blocking, and cancellation", async () => {
    const launcher = new FakeShoppingLauncher();
    const driver = makeDriver(launcher);
    await driver.open("https://www.suning.com/");
    const page = launcher.context.page;

    const firstCard = makeCardLocator({
      href: "//product.suning.com/000/1.html",
      price: "¥99",
      title: "商品1",
    });
    page.cards.items = [firstCard];
    page.pricedCards.countValue = 1;

    // Consecutive search updates DOM on same URL
    const secondCard = makeCardLocator({
      href: "//product.suning.com/000/2.html",
      price: "¥129",
      title: "商品2",
    });
    page.searchSubmit.onClick = () => {
      page.cards.items = [secondCard];
    };
    await driver.search("键盘", 1_000, new AbortController().signal);
    expect((await driver.extractCards(5, new AbortController().signal))[0]?.title).toBe("商品2");

    // Empty-result notice settles cleanly
    page.searchSubmit.onClick = () => {
      page.noResult.visible = true;
    };
    await driver.search("不存在的商品", 1_000, new AbortController().signal);
    expect(await driver.hasNoResultNotice()).toBe(true);

    // Timeout when cards never appear
    page.noResult.visible = false;
    page.cards.items = [];
    page.pricedCards.countValue = 0;
    page.searchSubmit.onClick = undefined;
    let clock = 0;
    const timingDriver = makeDriver(launcher, {
      now: () => {
        clock += 500;
        return clock;
      },
    });
    await timingDriver.open("https://www.suning.com/");
    await expect(
      timingDriver.search("超时测试", 200, new AbortController().signal),
    ).rejects.toMatchObject({ code: "ADAPTER_TIMEOUT" });

    // Blocking mid-search
    page.login.visible = true;
    await expect(
      driver.search("登录阻断", 1_000, new AbortController().signal),
    ).rejects.toMatchObject({ code: "LOGIN_REQUIRED" });
    page.login.visible = false;

    // Aborted signal
    const controller = new AbortController();
    controller.abort();
    await expect(driver.search("取消", 1_000, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("fails closed when search controls are missing or page is closed, and exposes diagnostics", async () => {
    const launcher = new FakeShoppingLauncher();
    const driver = makeDriver(launcher);

    await expect(driver.detectBlockingState()).rejects.toMatchObject({
      code: "SITE_LAYOUT_CHANGED",
    });

    await driver.open("https://www.suning.com/");
    const page = launcher.context.page;
    expect(await driver.describeState()).toStrictEqual({
      cardCount: 0,
      hasCaptcha: false,
      hasLogin: false,
      hasNoResult: false,
      hasSearchInput: true,
      url: "https://www.suning.com/",
    });

    page.searchInput.visible = false;
    await expect(driver.search("鼠标", 1_000, new AbortController().signal)).rejects.toMatchObject({
      code: "SITE_LAYOUT_CHANGED",
    });
    page.searchInput.visible = true;

    page.searchSubmit.clickError = new Error("detached");
    await expect(driver.search("鼠标", 1_000, new AbortController().signal)).rejects.toMatchObject({
      code: "SITE_LAYOUT_CHANGED",
    });

    await driver.close();
    expect(launcher.context.closeCalls).toBe(1);
    expect(await driver.describeState()).toBeUndefined();
  });

  it("validates URL and constructor options", async () => {
    const launcher = new FakeShoppingLauncher();
    const driver = makeDriver(launcher);

    await expect(driver.open("ftp://www.suning.com/")).rejects.toThrow(/http or https/u);
    await expect(driver.open("https://user:pass@www.suning.com/")).rejects.toThrow(/credentials/u);
    expect(
      () => new PlaywrightShoppingPageDriver({ launcher, profileDir: " ", site: "suning" }),
    ).toThrow(/profile directory/u);
    expect(
      () =>
        new PlaywrightShoppingPageDriver({
          launcher,
          navigationTimeoutMs: 0,
          profileDir: "data/test",
          site: "suning",
        }),
    ).toThrow(/timing values/u);
  });
});
