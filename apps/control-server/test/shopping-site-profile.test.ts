import { describe, expect, it } from "vitest";

import {
  getShoppingSiteProfile,
  isSupportedShoppingSite,
  normalizeProductUrl,
  normalizeRawShoppingCard,
  parseShoppingPrice,
  parseShoppingRating,
} from "../src/adapters/shopping-site-profile.js";

const collectedAt = "2026-12-04T13:00:00.000Z";

describe("shopping site profile and card normalization", () => {
  it("recognizes supported shopping sites and exposes profiles", () => {
    expect(isSupportedShoppingSite("suning")).toBe(true);
    expect(isSupportedShoppingSite("taobao")).toBe(false);

    const profile = getShoppingSiteProfile("suning");
    expect(profile.id).toBe("suning");
    expect(profile.defaultEntryUrl).toBe("https://www.suning.com/");
    expect(profile.selectors.searchInput).toBe("#searchKeywords");
  });

  it("normalizes protocol-relative and https product URLs and rejects unsafe schemes", () => {
    expect(normalizeProductUrl("//product.suning.com/0000000000/12412505322.html")).toBe(
      "https://product.suning.com/0000000000/12412505322.html",
    );
    expect(normalizeProductUrl("  https://product.suning.com/item/1.html  ")).toBe(
      "https://product.suning.com/item/1.html",
    );
    expect(normalizeProductUrl("http://product.suning.com/item/1.html")).toBeNull();
    expect(normalizeProductUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeProductUrl("https://user:pass@product.suning.com/item/1.html")).toBeNull();
    expect(normalizeProductUrl("   ")).toBeNull();
    expect(normalizeProductUrl(null)).toBeNull();
  });

  it("parses formatted prices and rejects zero, negative, or oversized values", () => {
    expect(parseShoppingPrice("¥97.00")).toBe(97);
    expect(parseShoppingPrice("￥ 1,299.50")).toBe(1299.5);
    expect(parseShoppingPrice("RMB 199")).toBe(199);
    expect(parseShoppingPrice("¥0.00")).toBeNull();
    expect(parseShoppingPrice("¥1,000,001")).toBeNull();
    expect(parseShoppingPrice("暂无报价")).toBeNull();
    expect(parseShoppingPrice(null)).toBeNull();
  });

  it("parses optional numeric ratings within 0..5", () => {
    expect(parseShoppingRating("4.85")).toBe(4.85);
    expect(parseShoppingRating("5")).toBe(5);
    expect(parseShoppingRating("6.2")).toBeNull();
    expect(parseShoppingRating("暂无评分")).toBeNull();
    expect(parseShoppingRating(null)).toBeNull();
    expect(parseShoppingRating(undefined)).toBeNull();
  });

  it("normalizes valid cards, strips duplicated sellPoint suffix, and drops incomplete cards", () => {
    const normalized = normalizeRawShoppingCard(
      {
        href: "//product.suning.com/0000000000/12412505322.html",
        priceText: "¥ 97.00",
        ratingText: null,
        salesText: " 1000+评价 ",
        sellPoint: "通话降噪 长续航",
        shopName: " 苏宁自营 ",
        title: "漫步者 X1 蓝牙耳机 \n 通话降噪 长续航",
      },
      { collectedAt, site: "suning" },
    );

    expect(normalized).toStrictEqual({
      attributes: {
        sellPoint: "通话降噪 长续航",
        site: "suning",
      },
      collectedAt,
      price: 97,
      rating: null,
      salesText: "1000+评价",
      shopName: "苏宁自营",
      title: "漫步者 X1 蓝牙耳机",
      url: "https://product.suning.com/0000000000/12412505322.html",
    });

    const emptyOptionalFields = normalizeRawShoppingCard(
      {
        href: "https://product.suning.com/000/1.html",
        priceText: "49.9",
        salesText: "   ",
        sellPoint: "   ",
        shopName: "",
        title: "A".repeat(250),
      },
      { collectedAt, site: "suning" },
    );
    expect(emptyOptionalFields).toMatchObject({
      attributes: { site: "suning" },
      price: 49.9,
      salesText: null,
      shopName: null,
      title: "A".repeat(200),
    });

    expect(
      normalizeRawShoppingCard(
        {
          href: "https://product.suning.com/000/1.html",
          priceText: null,
          salesText: null,
          shopName: null,
          title: "未加载价格的商品",
        },
        { collectedAt, site: "suning" },
      ),
    ).toBeNull();
    expect(
      normalizeRawShoppingCard(
        {
          href: "http://insecure.example/item",
          priceText: "¥50",
          salesText: null,
          shopName: null,
          title: "不安全链接",
        },
        { collectedAt, site: "suning" },
      ),
    ).toBeNull();
    expect(
      normalizeRawShoppingCard(
        {
          href: "https://product.suning.com/000/1.html",
          priceText: "¥50",
          salesText: null,
          shopName: null,
          title: "   ",
        },
        { collectedAt, site: "suning" },
      ),
    ).toBeNull();
  });
});
