import type { ProductCandidate } from "./product-search-adapter.js";

export type ShoppingSiteId = "suning";

export const SUPPORTED_SHOPPING_SITES: readonly ShoppingSiteId[] = ["suning"];

export interface RawShoppingCard {
  href: string | null;
  priceText: string | null;
  ratingText?: string | null;
  salesText: string | null;
  sellPoint?: string | null;
  shopName: string | null;
  title: string | null;
}

export interface ShoppingSiteSelectors {
  captchaSelector: string;
  captchaText: RegExp;
  cardFallbackLink: string;
  cardPrice: string;
  cardRating?: string;
  cardSales: string;
  cardSellPoint: string;
  cardShop: string;
  cardTitleLink: string;
  loginSelector: string;
  loginUrlPatterns: readonly RegExp[];
  noResult: string;
  resultCard: string;
  searchInput: string;
  searchSubmit: string;
}

export interface ShoppingSiteProfile {
  defaultAdapterVersion: string;
  defaultEntryUrl: string;
  id: ShoppingSiteId;
  selectors: ShoppingSiteSelectors;
  source: string;
}

const SUNING_PROFILE: ShoppingSiteProfile = {
  defaultAdapterVersion: "shopping-suning-playwright-v1",
  defaultEntryUrl: "https://www.suning.com/",
  id: "suning",
  selectors: {
    captchaSelector:
      '[class*="captcha"], [id*="captcha"], iframe[src*="captcha"], .nc-container, #nc_1_wrapper',
    captchaText: /请完成安全验证|滑动验证|安全验证/u,
    cardFallbackLink: ".img-block a",
    cardPrice: ".price-box .def-price",
    cardSales: ".info-evaluate a",
    cardSellPoint: ".title-selling-point a .sell-point",
    cardShop: ".store-stock a, .store-class a",
    cardTitleLink: ".title-selling-point a",
    loginSelector: 'input[name="username"][placeholder*="手机"], .login-form #userName',
    loginUrlPatterns: [/passport\.suning\.com/iu, /\/login(?:\.aspx|\b)/iu],
    noResult: ".no-result-tips, .no-result, #noResult, .search-no-result",
    resultCard: "#product-list li.item-wrap",
    searchInput: "#searchKeywords",
    searchSubmit: "#searchSubmit",
  },
  source: "suning",
};

const SITE_PROFILES: Readonly<Record<ShoppingSiteId, ShoppingSiteProfile>> = {
  suning: SUNING_PROFILE,
};

const PRICE_PATTERN = /(?:￥|¥|RMB\s*)?(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{1,2}))?/u;
const RATING_PATTERN = /(\d+(?:\.\d+)?)/u;
const MAX_PRICE = 1_000_000;
const MAX_TITLE_LENGTH = 200;
const MAX_ATTRIBUTE_VALUE_LENGTH = 200;
const MAX_SHORT_TEXT_LENGTH = 100;

export function isSupportedShoppingSite(value: string): value is ShoppingSiteId {
  return (SUPPORTED_SHOPPING_SITES as readonly string[]).includes(value);
}

export function getShoppingSiteProfile(siteId: ShoppingSiteId): ShoppingSiteProfile {
  return SITE_PROFILES[siteId];
}

export function normalizeProductUrl(rawHref: string | null): string | null {
  if (rawHref === null) {
    return null;
  }
  const trimmed = rawHref.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const candidate = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username.length > 0 || parsed.password.length > 0) {
    return null;
  }
  return parsed.toString();
}

export function parseShoppingPrice(rawPrice: string | null): number | null {
  if (rawPrice === null) {
    return null;
  }
  const compact = rawPrice.replace(/\s+/gu, "");
  const match = PRICE_PATTERN.exec(compact);
  if (match?.[1] === undefined) {
    return null;
  }
  const whole = Number(match[1].replaceAll(",", ""));
  const fraction = match[2] === undefined ? 0 : Number(`0.${match[2]}`);
  const value = Number((whole + fraction).toFixed(2));
  if (!Number.isFinite(value) || value <= 0 || value > MAX_PRICE) {
    return null;
  }
  return value;
}

export function parseShoppingRating(rawRating: string | null | undefined): number | null {
  if (rawRating === null || rawRating === undefined) {
    return null;
  }
  const match = RATING_PATTERN.exec(rawRating.trim());
  if (match?.[1] === undefined) {
    return null;
  }
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0 || value > 5) {
    return null;
  }
  return Number(value.toFixed(2));
}

function normalizeWhitespace(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

function normalizeOptionalField(
  value: string | null | undefined,
  maxLength: number,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const normalized = normalizeWhitespace(value).slice(0, maxLength).trim();
  return normalized.length === 0 ? null : normalized;
}

export function normalizeRawShoppingCard(
  raw: RawShoppingCard,
  options: { collectedAt: string; site: ShoppingSiteId },
): ProductCandidate | null {
  const price = parseShoppingPrice(raw.priceText);
  if (price === null) {
    return null;
  }
  const url = normalizeProductUrl(raw.href);
  if (url === null) {
    return null;
  }
  const rawTitle = normalizeOptionalField(raw.title, MAX_TITLE_LENGTH * 2);
  if (rawTitle === null) {
    return null;
  }

  const sellPoint = normalizeOptionalField(raw.sellPoint, MAX_ATTRIBUTE_VALUE_LENGTH);
  let titleText = rawTitle;
  if (sellPoint !== null && titleText.endsWith(sellPoint)) {
    const stripped = normalizeWhitespace(titleText.slice(0, titleText.length - sellPoint.length));
    if (stripped.length > 0) {
      titleText = stripped;
    }
  }
  const title = titleText.slice(0, MAX_TITLE_LENGTH).trim();
  if (title.length === 0) {
    return null;
  }

  const attributes: Record<string, string> = { site: options.site };
  if (sellPoint !== null) {
    attributes.sellPoint = sellPoint;
  }

  return {
    attributes,
    collectedAt: options.collectedAt,
    price,
    rating: parseShoppingRating(raw.ratingText),
    salesText: normalizeOptionalField(raw.salesText, MAX_SHORT_TEXT_LENGTH),
    shopName: normalizeOptionalField(raw.shopName, MAX_SHORT_TEXT_LENGTH),
    title,
    url,
  };
}
