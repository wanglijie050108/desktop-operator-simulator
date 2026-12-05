import { describe, expect, it } from "vitest";

import { createShoppingProductAdapter } from "../src/adapters/shopping-adapter-factory.js";
import type {
  PlaywrightShoppingPageDriverOptions,
  ShoppingPageBlockingState,
  ShoppingPageDriver,
} from "../src/adapters/shopping-page-driver.js";
import { PlaywrightProductSearchAdapter } from "../src/adapters/shopping-playwright-adapter.js";
import type { RawShoppingCard } from "../src/adapters/shopping-site-profile.js";
import type { ShoppingSiteConfig } from "../src/config.js";

const CONFIG: ShoppingSiteConfig = {
  adapterVersion: "shopping-suning-playwright-v1",
  bypassProxy: true,
  headless: false,
  maxCandidates: 25,
  profileDir: "./data/profiles/shopping",
  site: "suning",
  timeoutMs: 45_000,
  url: "https://www.suning.com/",
};

class FakeDriver implements ShoppingPageDriver {
  public openCalls = 0;

  public open(): Promise<void> {
    this.openCalls += 1;
    return Promise.resolve();
  }

  public detectBlockingState(): Promise<ShoppingPageBlockingState> {
    return Promise.resolve(null);
  }

  public search(): Promise<void> {
    return Promise.resolve();
  }

  public extractCards(): Promise<RawShoppingCard[]> {
    return Promise.resolve([
      {
        href: "https://product.suning.com/000/1.html",
        priceText: "¥120.00",
        salesText: "50+评价",
        shopName: "苏宁自营",
        title: "工厂测试商品",
      },
    ]);
  }

  public hasNoResultNotice(): Promise<boolean> {
    return Promise.resolve(false);
  }

  public close(): Promise<void> {
    return Promise.resolve();
  }
}

describe("createShoppingProductAdapter", () => {
  it("passes the configured driver options and metadata to the adapter", async () => {
    let capturedOptions: PlaywrightShoppingPageDriverOptions | undefined;
    const driver = new FakeDriver();
    const adapter = createShoppingProductAdapter(CONFIG, (options) => {
      capturedOptions = options;
      return driver;
    });

    const req = {
      maxPrice: 200,
      preferences: [],
      query: "鼠标",
      signal: new AbortController().signal,
      taskId: "77777777-7777-4777-8777-777777777777",
    };
    await adapter.open(req);
    await adapter.search(req);
    const extracted = await adapter.extract(req);

    expect(capturedOptions).toStrictEqual({
      bypassProxy: true,
      headless: false,
      profileDir: "./data/profiles/shopping",
      site: "suning",
    });
    expect(extracted.adapterVersion).toBe("shopping-suning-playwright-v1");
    expect(extracted.source).toBe("suning");
    expect(extracted.candidates).toHaveLength(1);
    expect(driver.openCalls).toBe(1);
  });

  it("creates a Playwright-backed adapter by default", () => {
    const adapter = createShoppingProductAdapter(CONFIG);
    expect(adapter).toBeInstanceOf(PlaywrightProductSearchAdapter);
  });
});
