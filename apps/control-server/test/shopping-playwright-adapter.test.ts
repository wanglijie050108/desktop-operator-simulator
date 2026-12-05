import { describe, expect, it } from "vitest";

import { AdapterError } from "../src/adapters/adapter-error.js";
import type { ProductSearchAdapterRequest } from "../src/adapters/product-search-adapter.js";
import type {
  ShoppingPageBlockingState,
  ShoppingPageDriver,
  ShoppingPageState,
} from "../src/adapters/shopping-page-driver.js";
import { PlaywrightProductSearchAdapter } from "../src/adapters/shopping-playwright-adapter.js";
import type { RawShoppingCard } from "../src/adapters/shopping-site-profile.js";

const TASK_ID = "77777777-7777-4777-8777-777777777777";
const FIXED_NOW = new Date("2026-12-04T12:00:00.000Z");

class FakeShoppingDriver implements ShoppingPageDriver {
  public blocking: ShoppingPageBlockingState = null;
  public cards: RawShoppingCard[] = [
    {
      href: "//product.suning.com/0000000000/101.html",
      priceText: "¥199.00",
      salesText: "100+评价",
      sellPoint: "静音办公",
      shopName: "苏宁自营",
      title: "无线鼠标 A 静音办公",
    },
    {
      href: "https://product.suning.com/0000000000/101.html",
      priceText: "¥199.00",
      salesText: "100+评价",
      shopName: "苏宁自营",
      title: "重复链接商品",
    },
    {
      href: "//product.suning.com/0000000000/102.html",
      priceText: null,
      salesText: null,
      shopName: null,
      title: "无价格商品",
    },
  ];
  public closeCalls = 0;
  public noResult = false;
  public openCalls = 0;
  public searchCalls = 0;
  public searchDelayMs = 0;
  public searchError: Error | undefined;
  public active = 0;
  public maxActive = 0;

  public open(): Promise<void> {
    this.openCalls += 1;
    return Promise.resolve();
  }

  public detectBlockingState(): Promise<ShoppingPageBlockingState> {
    return Promise.resolve(this.blocking);
  }

  public async search(): Promise<void> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    this.searchCalls += 1;
    try {
      if (this.searchDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.searchDelayMs));
      }
      if (this.searchError !== undefined) {
        throw this.searchError;
      }
    } finally {
      this.active -= 1;
    }
  }

  public extractCards(): Promise<RawShoppingCard[]> {
    return Promise.resolve(this.cards);
  }

  public hasNoResultNotice(): Promise<boolean> {
    return Promise.resolve(this.noResult);
  }

  public describeState(): Promise<ShoppingPageState | undefined> {
    return Promise.resolve({
      cardCount: this.cards.length,
      hasCaptcha: false,
      hasLogin: false,
      hasNoResult: this.noResult,
      hasSearchInput: true,
      url: "https://search.suning.com/%E9%BC%A0%E6%A0%87/",
    });
  }

  public close(): Promise<void> {
    this.closeCalls += 1;
    return Promise.resolve();
  }
}

function searchRequest(
  overrides: Partial<ProductSearchAdapterRequest> = {},
): ProductSearchAdapterRequest {
  return {
    maxPrice: 300,
    preferences: ["静音"],
    query: "无线鼠标",
    signal: new AbortController().signal,
    taskId: TASK_ID,
    ...overrides,
  };
}

function createAdapter(driver: FakeShoppingDriver): PlaywrightProductSearchAdapter {
  return new PlaywrightProductSearchAdapter({
    driver,
    now: () => FIXED_NOW,
    site: "suning",
  });
}

describe("PlaywrightProductSearchAdapter", () => {
  it("opens, searches, normalizes, and deduplicates candidates", async () => {
    const driver = new FakeShoppingDriver();
    const adapter = createAdapter(driver);
    const req = searchRequest();

    await adapter.open(req);
    await adapter.search(req);
    const result = await adapter.extract(req);

    expect(driver.openCalls).toBe(1);
    expect(driver.searchCalls).toBe(1);
    expect(result).toStrictEqual({
      adapterVersion: "shopping-suning-playwright-v1",
      candidates: [
        {
          attributes: { sellPoint: "静音办公", site: "suning" },
          collectedAt: FIXED_NOW.toISOString(),
          price: 199,
          rating: null,
          salesText: "100+评价",
          shopName: "苏宁自营",
          title: "无线鼠标 A",
          url: "https://product.suning.com/0000000000/101.html",
        },
      ],
      source: "suning",
    });
  });

  it("returns empty candidates when the page reports no matching products", async () => {
    const driver = new FakeShoppingDriver();
    driver.noResult = true;
    const adapter = createAdapter(driver);

    const result = await adapter.extract(searchRequest());
    expect(result.candidates).toStrictEqual([]);
  });

  it("fails closed with SITE_LAYOUT_CHANGED when zero valid candidates are extracted", async () => {
    const driver = new FakeShoppingDriver();
    driver.cards = [];
    const adapter = createAdapter(driver);

    await expect(adapter.extract(searchRequest())).rejects.toMatchObject({
      code: "SITE_LAYOUT_CHANGED",
    });
  });

  it.each(["LOGIN_REQUIRED", "CAPTCHA_REQUIRED"] as const)(
    "propagates %s from open and extract",
    async (code) => {
      const driver = new FakeShoppingDriver();
      driver.blocking = code;
      const adapter = createAdapter(driver);

      await expect(adapter.open(searchRequest())).rejects.toMatchObject({ code });
      await expect(adapter.extract(searchRequest())).rejects.toMatchObject({ code });
    },
  );

  it("maps unexpected errors to SITE_LAYOUT_CHANGED while preserving AbortError and TimeoutError", async () => {
    const driver = new FakeShoppingDriver();
    const adapter = createAdapter(driver);

    driver.searchError = new Error("unexpected DOM exception");
    await expect(adapter.search(searchRequest())).rejects.toMatchObject({
      code: "SITE_LAYOUT_CHANGED",
    });

    driver.searchError = new DOMException("timed out", "TimeoutError");
    await expect(adapter.search(searchRequest())).rejects.toMatchObject({
      name: "TimeoutError",
    });

    driver.searchError = new AdapterError("NETWORK_ERROR", "offline");
    await expect(adapter.search(searchRequest())).rejects.toMatchObject({
      code: "NETWORK_ERROR",
    });
  });

  it("honours aborted signals before interacting with the driver", async () => {
    const driver = new FakeShoppingDriver();
    const adapter = createAdapter(driver);
    const controller = new AbortController();
    controller.abort();

    await expect(adapter.open(searchRequest({ signal: controller.signal }))).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(driver.openCalls).toBe(0);
  });

  it("serializes concurrent operations and delegates describeState and close", async () => {
    const driver = new FakeShoppingDriver();
    driver.searchDelayMs = 20;
    const adapter = createAdapter(driver);

    await Promise.all([adapter.search(searchRequest()), adapter.search(searchRequest())]);
    expect(driver.maxActive).toBe(1);

    await expect(adapter.describeState()).resolves.toMatchObject({ hasSearchInput: true });
    await adapter.close();
    expect(driver.closeCalls).toBe(1);
  });

  it("validates constructor arguments", () => {
    const driver = new FakeShoppingDriver();
    expect(
      () =>
        new PlaywrightProductSearchAdapter({
          driver,
          entryUrl: "ftp://suning.com",
          site: "suning",
        }),
    ).toThrow(/http or https/u);
    expect(
      () =>
        new PlaywrightProductSearchAdapter({
          driver,
          entryUrl: "https://user:pass@www.suning.com/",
          site: "suning",
        }),
    ).toThrow(/credentials/u);
    expect(
      () => new PlaywrightProductSearchAdapter({ adapterVersion: " ", driver, site: "suning" }),
    ).toThrow(/adapterVersion/u);
    expect(
      () => new PlaywrightProductSearchAdapter({ driver, site: "suning", source: " " }),
    ).toThrow(/source/u);
    expect(
      () => new PlaywrightProductSearchAdapter({ driver, site: "suning", timeoutMs: 0 }),
    ).toThrow(/timeoutMs/u);
    expect(
      () => new PlaywrightProductSearchAdapter({ driver, maxCandidates: 101, site: "suning" }),
    ).toThrow(/maxCandidates/u);
  });
});
