import { chromium } from "playwright";

import { AdapterError } from "./adapter-error.js";

/**
 * Narrow browser surface used by the AI page adapter. It is intentionally smaller than
 * Playwright's Page/Locator types so the adapter's selector and completion logic can be
 * unit-tested with a fake page. The production launcher casts Playwright objects to this
 * shape at the boundary; no workflow ever sees Playwright types.
 */

export type AiPageBlockingState = "LOGIN_REQUIRED" | "CAPTCHA_REQUIRED" | null;

export interface AiPageState {
  hasCaptcha: boolean;
  hasLogin: boolean;
  hasPrompt: boolean;
  url: string;
}

export interface AiPageLocator {
  click(options?: { timeout?: number }): Promise<void>;
  count(): Promise<number>;
  fill(value: string): Promise<void>;
  first(): AiPageLocator;
  getAttribute(name: string): Promise<string | null>;
  innerText(options?: { timeout?: number }): Promise<string>;
  isVisible(): Promise<boolean>;
  last(): AiPageLocator;
  waitFor(options: { state: "visible"; timeout?: number }): Promise<void>;
}

export interface AiPageLike {
  close(): Promise<void>;
  getByPlaceholder(value: string | RegExp): AiPageLocator;
  getByText(value: string | RegExp): AiPageLocator;
  goto(
    url: string,
    options?: { timeout?: number; waitUntil?: "domcontentloaded" },
  ): Promise<unknown>;
  isClosed(): boolean;
  locator(selector: string): AiPageLocator;
  setDefaultTimeout(timeout: number): void;
  title(): Promise<string>;
  url(): string;
}

export interface AiBrowserContextLike {
  close(): Promise<void>;
  newPage(): Promise<AiPageLike>;
  pages(): AiPageLike[];
}

export interface AiBrowserLauncher {
  launchPersistentContext(
    profileDir: string,
    options: {
      headless: boolean;
      locale: string;
      viewport: { height: number; width: number };
    },
  ): Promise<AiBrowserContextLike>;
}

export interface AiPageDriver {
  close(): Promise<void>;
  describeState?(): Promise<AiPageState | undefined>;
  detectBlockingState(): Promise<AiPageBlockingState>;
  fillPrompt(text: string): Promise<void>;
  open(url: string): Promise<void>;
  submit(): Promise<void>;
  waitForAnswer(timeoutMs: number, signal: AbortSignal): Promise<string>;
}

export interface PlaywrightAiPageDriverOptions {
  answerStableMs?: number;
  headless?: boolean;
  launcher?: AiBrowserLauncher;
  navigationTimeoutMs?: number;
  now?: () => number;
  pollIntervalMs?: number;
  profileDir: string;
  sleep?: (milliseconds: number) => Promise<void>;
  viewport?: { height: number; width: number };
}

export const AI_PAGE_PROMPT_PLACEHOLDER = /给 DeepSeek 发送消息/u;
export const AI_PAGE_SEND_BUTTON_SELECTOR =
  'div[role="button"].ds-button--primary.ds-button--filled.ds-button--circle';
export const AI_PAGE_ANSWER_SELECTOR = ".ds-assistant-message-main-content";
export const AI_PAGE_LOGIN_PHONE_SELECTOR = 'input[placeholder="请输入手机号"]';
export const AI_PAGE_CAPTCHA_SELECTOR =
  '[class*="captcha"], [id*="captcha"], iframe[src*="captcha"]';
export const AI_PAGE_CAPTCHA_TEXT = /请完成验证/u;

const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000;
const DEFAULT_ANSWER_STABLE_MS = 1_500;
const DEFAULT_POLL_INTERVAL_MS = 250;
const SUBMIT_ENABLED_WAIT_MS = 2_000;

const defaultLauncher: AiBrowserLauncher = {
  async launchPersistentContext(profileDir, options) {
    return chromium.launchPersistentContext(profileDir, options);
  },
};

/**
 * Playwright implementation of the DeepSeek AI page driver.
 *
 * It only uses a fixed, configured page URL. Selectors are the calibrated semantic classes
 * from the 2026-11-30 Phase 0 inspection; hashed class suffixes are deliberately ignored.
 * Any missing/ambiguous control fails closed with `SITE_LAYOUT_CHANGED`.
 */
export class PlaywrightAiPageDriver implements AiPageDriver {
  private readonly answerStableMs: number;
  private readonly headless: boolean;
  private readonly launcher: AiBrowserLauncher;
  private readonly navigationTimeoutMs: number;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly viewport: { height: number; width: number };
  private context: AiBrowserContextLike | undefined;
  private page: AiPageLike | undefined;

  public constructor(private readonly options: PlaywrightAiPageDriverOptions) {
    if (options.profileDir.trim().length === 0) {
      throw new Error("AI page profile directory must not be empty");
    }
    this.answerStableMs = options.answerStableMs ?? DEFAULT_ANSWER_STABLE_MS;
    this.headless = options.headless ?? true;
    this.launcher = options.launcher ?? defaultLauncher;
    this.navigationTimeoutMs = options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.sleep =
      options.sleep ??
      ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.viewport = options.viewport ?? { height: 900, width: 1440 };
    if (this.answerStableMs < 1 || this.navigationTimeoutMs < 1 || this.pollIntervalMs < 1) {
      throw new Error("AI page timing values must be positive");
    }
  }

  public async open(url: string): Promise<void> {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("AI page URL must use http or https");
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      throw new Error("AI page URL must not contain credentials");
    }

    const page = await this.ensurePage();
    const currentUrl = page.url();
    let sameOrigin: boolean;
    try {
      sameOrigin = new URL(currentUrl).origin === parsed.origin;
    } catch {
      sameOrigin = false;
    }
    if (sameOrigin) {
      // Reuse the current conversation instead of creating a new chat for every ask.
      // New-chat churn is one of the behaviors that triggered DeepSeek's risk controls.
      return;
    }

    try {
      await page.goto(url, {
        timeout: this.navigationTimeoutMs,
        waitUntil: "domcontentloaded",
      });
    } catch {
      throw new AdapterError("NETWORK_ERROR", "AI page could not be loaded");
    }
  }

  public async describeState(): Promise<AiPageState | undefined> {
    const page = this.page;
    if (page === undefined || page.isClosed()) {
      return undefined;
    }
    const url = page.url();
    const hasLogin =
      url.includes("/sign_in") ||
      (await this.isVisible(page.locator(AI_PAGE_LOGIN_PHONE_SELECTOR).first()));
    const hasCaptcha =
      (await this.isVisible(page.locator(AI_PAGE_CAPTCHA_SELECTOR).first())) ||
      (await this.isVisible(page.getByText(AI_PAGE_CAPTCHA_TEXT).first()));
    const hasPrompt =
      (await this.isVisible(page.getByPlaceholder(AI_PAGE_PROMPT_PLACEHOLDER).first())) ||
      (await this.isVisible(page.locator("textarea").first()));
    return { hasCaptcha, hasLogin, hasPrompt, url };
  }

  public async detectBlockingState(): Promise<AiPageBlockingState> {
    const page = this.requirePage();
    if (page.isClosed()) {
      throw new AdapterError("SITE_LAYOUT_CHANGED", "AI page was closed");
    }
    if (page.url().includes("/sign_in")) {
      return "LOGIN_REQUIRED";
    }
    if (await this.isVisible(page.locator(AI_PAGE_LOGIN_PHONE_SELECTOR).first())) {
      return "LOGIN_REQUIRED";
    }
    if (await this.isVisible(page.locator(AI_PAGE_CAPTCHA_SELECTOR).first())) {
      return "CAPTCHA_REQUIRED";
    }
    if (await this.isVisible(page.getByText(AI_PAGE_CAPTCHA_TEXT).first())) {
      return "CAPTCHA_REQUIRED";
    }
    return null;
  }

  public async fillPrompt(text: string): Promise<void> {
    const page = this.requirePage();
    const placeholder = page.getByPlaceholder(AI_PAGE_PROMPT_PLACEHOLDER).first();
    const target = (await this.isVisible(placeholder))
      ? placeholder
      : page.locator("textarea").first();
    if (!(await this.isVisible(target))) {
      throw new AdapterError("SITE_LAYOUT_CHANGED", "AI page prompt input was not found");
    }
    try {
      await target.fill(text);
    } catch {
      throw new AdapterError("SITE_LAYOUT_CHANGED", "AI page prompt input could not be filled");
    }
  }

  public async submit(): Promise<void> {
    const page = this.requirePage();
    const send = page.locator(AI_PAGE_SEND_BUTTON_SELECTOR).last();
    if (!(await this.isVisible(send))) {
      throw new AdapterError("SITE_LAYOUT_CHANGED", "AI page send button was not found");
    }

    let className = (await send.getAttribute("class")) ?? "";
    const deadline = this.now() + SUBMIT_ENABLED_WAIT_MS;
    while (className.includes("ds-button--disabled") && this.now() < deadline) {
      await this.sleep(100);
      className = (await send.getAttribute("class")) ?? "";
    }
    if (className.includes("ds-button--disabled")) {
      throw new AdapterError("SITE_LAYOUT_CHANGED", "AI page send button stayed disabled");
    }

    try {
      await send.click({ timeout: 5_000 });
    } catch {
      throw new AdapterError("SITE_LAYOUT_CHANGED", "AI page send button could not be clicked");
    }
  }

  public async waitForAnswer(timeoutMs: number, signal: AbortSignal): Promise<string> {
    const page = this.requirePage();
    const deadline = this.now() + timeoutMs;
    let lastText = "";
    let stableSince: number | null = null;

    while (this.now() <= deadline) {
      if (signal.aborted) {
        throw new DOMException("AI page request was cancelled", "AbortError");
      }
      const blocking = await this.detectBlockingState();
      if (blocking !== null) {
        throw new AdapterError(blocking, `AI page requires human intervention: ${blocking}`);
      }

      let text = "";
      try {
        const answer = page.locator(AI_PAGE_ANSWER_SELECTOR).last();
        if ((await answer.count()) > 0) {
          text = (await answer.innerText({ timeout: 2_000 })).trim();
        }
      } catch {
        if (page.isClosed()) {
          throw new AdapterError("SITE_LAYOUT_CHANGED", "AI page was closed while waiting");
        }
      }

      const observedAt = this.now();
      if (text === "") {
        lastText = "";
        stableSince = null;
      } else if (text !== lastText) {
        lastText = text;
        stableSince = observedAt;
      } else if (stableSince !== null && observedAt - stableSince >= this.answerStableMs) {
        return text;
      }

      if (observedAt >= deadline) {
        break;
      }
      await this.sleep(this.pollIntervalMs);
    }

    throw new AdapterError(
      "ADAPTER_TIMEOUT",
      "AI page answer did not stabilize before the timeout",
    );
  }

  public async close(): Promise<void> {
    const context = this.context;
    this.context = undefined;
    this.page = undefined;
    if (context !== undefined) {
      await context.close().catch(() => undefined);
    }
  }

  private async ensurePage(): Promise<AiPageLike> {
    if (this.page !== undefined && !this.page.isClosed()) {
      return this.page;
    }

    if (this.context === undefined) {
      try {
        this.context = await this.launcher.launchPersistentContext(this.options.profileDir, {
          headless: this.headless,
          locale: "zh-CN",
          viewport: this.viewport,
        });
      } catch {
        throw new AdapterError(
          "ADAPTER_NOT_CONFIGURED",
          "Playwright Chromium could not be launched",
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
      throw new AdapterError("SITE_LAYOUT_CHANGED", "AI page could not be opened");
    }
  }

  private requirePage(): AiPageLike {
    if (this.page === undefined || this.page.isClosed()) {
      throw new AdapterError("SITE_LAYOUT_CHANGED", "AI page is not open");
    }
    return this.page;
  }

  private async isVisible(locator: AiPageLocator): Promise<boolean> {
    try {
      return await locator.isVisible();
    } catch {
      return false;
    }
  }
}
