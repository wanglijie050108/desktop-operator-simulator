import { describe, expect, it } from "vitest";

import {
  AI_PAGE_ANSWER_SELECTOR,
  AI_PAGE_CAPTCHA_SELECTOR,
  AI_PAGE_LOGIN_PHONE_SELECTOR,
  AI_PAGE_SEND_BUTTON_SELECTOR,
  PlaywrightAiPageDriver,
  type AiBrowserContextLike,
  type AiBrowserLauncher,
  type AiPageLike,
  type AiPageLocator,
} from "../src/adapters/ai-page-driver.js";

class FakeLocator implements AiPageLocator {
  public className: string | null = null;
  public clickError: Error | undefined;
  public clicked = false;
  public countValue = 1;
  public filled: string | null = null;
  public innerTextError: Error | undefined;
  public text = "";
  public visible = true;

  public first(): AiPageLocator {
    return this;
  }

  public last(): AiPageLocator {
    return this;
  }

  public count(): Promise<number> {
    return Promise.resolve(this.countValue);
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
    return Promise.resolve();
  }

  public getAttribute(name: string): Promise<string | null> {
    return Promise.resolve(name === "class" ? this.className : null);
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

  public waitFor(): Promise<void> {
    return Promise.resolve();
  }
}

class FakePage implements AiPageLike {
  public answer = new FakeLocator();
  public captcha = new FakeLocator();
  public captchaText = new FakeLocator();
  public closed = false;
  public closeCalls = 0;
  public defaultTimeout: number | null = null;
  public gotoCalls = 0;
  public gotoUrl: string | null = null;
  public loginPhone = new FakeLocator();
  public prompt = new FakeLocator();
  public send = new FakeLocator();
  public textarea = new FakeLocator();
  public urlValue = "about:blank";
  private readonly locators = new Map<string, FakeLocator>();

  public constructor() {
    this.locators.set(AI_PAGE_ANSWER_SELECTOR, this.answer);
    this.locators.set(AI_PAGE_SEND_BUTTON_SELECTOR, this.send);
    this.locators.set(AI_PAGE_LOGIN_PHONE_SELECTOR, this.loginPhone);
    this.locators.set(AI_PAGE_CAPTCHA_SELECTOR, this.captcha);
    this.locators.set("textarea", this.textarea);
    this.loginPhone.visible = false;
    this.captcha.visible = false;
    this.captchaText.visible = false;
    this.send.className = "ds-button--primary ds-button--filled ds-button--circle";
  }

  public locator(selector: string): AiPageLocator {
    return this.locators.get(selector) ?? new FakeLocator();
  }

  public getByPlaceholder(): AiPageLocator {
    return this.prompt;
  }

  public getByText(): AiPageLocator {
    return this.captchaText;
  }

  public goto(url: string): Promise<unknown> {
    this.gotoCalls += 1;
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

  public title(): Promise<string> {
    return Promise.resolve("DeepSeek");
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

class FakeContext implements AiBrowserContextLike {
  public closeCalls = 0;
  public page = new FakePage();

  public pages(): AiPageLike[] {
    return [this.page];
  }

  public newPage(): Promise<AiPageLike> {
    return Promise.resolve(this.page);
  }

  public close(): Promise<void> {
    this.closeCalls += 1;
    return Promise.resolve();
  }
}

class FakeLauncher implements AiBrowserLauncher {
  public calls = 0;
  public context = new FakeContext();
  public launchError: Error | undefined;

  public launchPersistentContext(): Promise<AiBrowserContextLike> {
    this.calls += 1;
    if (this.launchError !== undefined) {
      return Promise.reject(this.launchError);
    }
    return Promise.resolve(this.context);
  }
}

function driver(
  launcher: FakeLauncher,
  overrides: {
    answerStableMs?: number;
    navigationTimeoutMs?: number;
    now?: () => number;
    pollIntervalMs?: number;
    sleep?: (milliseconds: number) => Promise<void>;
  } = {},
): PlaywrightAiPageDriver {
  return new PlaywrightAiPageDriver({
    answerStableMs: overrides.answerStableMs ?? 1,
    launcher,
    navigationTimeoutMs: overrides.navigationTimeoutMs ?? 1_000,
    pollIntervalMs: overrides.pollIntervalMs ?? 1,
    profileDir: "data/test-ai-profile",
    ...(overrides.now === undefined ? {} : { now: overrides.now }),
    ...(overrides.sleep === undefined ? {} : { sleep: overrides.sleep }),
  });
}

describe("PlaywrightAiPageDriver", () => {
  it("opens the configured page, fills the prompt and submits", async () => {
    const launcher = new FakeLauncher();
    const ai = driver(launcher);

    await ai.open("https://chat.deepseek.com/");
    await ai.fillPrompt("1+1等于几？");
    await ai.submit();

    expect(launcher.calls).toBe(1);
    expect(launcher.context.page.gotoUrl).toBe("https://chat.deepseek.com/");
    expect(launcher.context.page.defaultTimeout).toBe(1_000);
    expect(launcher.context.page.prompt.filled).toBe("1+1等于几？");
    expect(launcher.context.page.send.clicked).toBe(true);
  });

  it("reuses the current conversation instead of navigating again", async () => {
    const launcher = new FakeLauncher();
    const ai = driver(launcher);
    await ai.open("https://chat.deepseek.com/");
    expect(launcher.context.page.gotoCalls).toBe(1);

    launcher.context.page.urlValue = "https://chat.deepseek.com/a/chat/s/abc";
    await ai.open("https://chat.deepseek.com/");

    expect(launcher.context.page.gotoCalls).toBe(1);
  });

  it("falls back to the first textarea when the placeholder is hidden", async () => {
    const launcher = new FakeLauncher();
    launcher.context.page.prompt.visible = false;
    const ai = driver(launcher);

    await ai.open("https://chat.deepseek.com/");
    await ai.fillPrompt("fallback");

    expect(launcher.context.page.textarea.filled).toBe("fallback");
  });

  it("rejects when the prompt input is missing", async () => {
    const launcher = new FakeLauncher();
    launcher.context.page.prompt.visible = false;
    launcher.context.page.textarea.visible = false;
    const ai = driver(launcher);

    await ai.open("https://chat.deepseek.com/");

    await expect(ai.fillPrompt("x")).rejects.toMatchObject({ code: "SITE_LAYOUT_CHANGED" });
  });

  it("detects login, captcha, and a clear page", async () => {
    const launcher = new FakeLauncher();
    const ai = driver(launcher);
    await ai.open("https://chat.deepseek.com/");
    const page = launcher.context.page;

    expect(await ai.detectBlockingState()).toBeNull();
    page.urlValue = "https://chat.deepseek.com/sign_in";
    expect(await ai.detectBlockingState()).toBe("LOGIN_REQUIRED");
    page.urlValue = "https://chat.deepseek.com/";
    page.loginPhone.visible = true;
    expect(await ai.detectBlockingState()).toBe("LOGIN_REQUIRED");
    page.loginPhone.visible = false;
    page.captcha.visible = true;
    expect(await ai.detectBlockingState()).toBe("CAPTCHA_REQUIRED");
    page.captcha.visible = false;
    page.captchaText.visible = true;
    expect(await ai.detectBlockingState()).toBe("CAPTCHA_REQUIRED");
  });

  it("describes the current page for failure diagnostics", async () => {
    const launcher = new FakeLauncher();
    const ai = driver(launcher);
    await ai.open("https://chat.deepseek.com/");
    const page = launcher.context.page;

    expect(await ai.describeState()).toStrictEqual({
      hasCaptcha: false,
      hasLogin: false,
      hasPrompt: true,
      url: "https://chat.deepseek.com/",
    });

    page.loginPhone.visible = true;
    expect((await ai.describeState())?.hasLogin).toBe(true);
    page.captcha.visible = true;
    expect((await ai.describeState())?.hasCaptcha).toBe(true);

    page.closed = true;
    expect(await ai.describeState()).toBeUndefined();
  });

  it("rejects a missing send button", async () => {
    const launcher = new FakeLauncher();
    launcher.context.page.send.visible = false;
    const ai = driver(launcher);
    await ai.open("https://chat.deepseek.com/");

    await expect(ai.submit()).rejects.toMatchObject({ code: "SITE_LAYOUT_CHANGED" });
  });

  it("waits for a disabled send button to become enabled", async () => {
    const launcher = new FakeLauncher();
    launcher.context.page.send.className = "ds-button--primary ds-button--disabled";
    let sleeps = 0;
    const ai = driver(launcher, {
      sleep: () => {
        sleeps += 1;
        launcher.context.page.send.className = "ds-button--primary";
        return Promise.resolve();
      },
    });
    await ai.open("https://chat.deepseek.com/");

    await ai.submit();

    expect(sleeps).toBe(1);
    expect(launcher.context.page.send.clicked).toBe(true);
  });

  it("rejects a send button that stays disabled", async () => {
    const launcher = new FakeLauncher();
    launcher.context.page.send.className = "ds-button--primary ds-button--disabled";
    let clock = 0;
    const ai = driver(launcher, {
      now: () => {
        clock += 1_000;
        return clock;
      },
      sleep: () => Promise.resolve(),
    });
    await ai.open("https://chat.deepseek.com/");

    await expect(ai.submit()).rejects.toMatchObject({ code: "SITE_LAYOUT_CHANGED" });
  });

  it("maps a click failure to a layout failure", async () => {
    const launcher = new FakeLauncher();
    launcher.context.page.send.clickError = new Error("click failed");
    const ai = driver(launcher);
    await ai.open("https://chat.deepseek.com/");

    await expect(ai.submit()).rejects.toMatchObject({ code: "SITE_LAYOUT_CHANGED" });
  });

  it("returns the last answer once its text is stable", async () => {
    const launcher = new FakeLauncher();
    launcher.context.page.answer.text = "2";
    const ai = driver(launcher);
    await ai.open("https://chat.deepseek.com/");

    await expect(ai.waitForAnswer(1_000, new AbortController().signal)).resolves.toBe("2");
  });

  it("times out when the answer never appears", async () => {
    const launcher = new FakeLauncher();
    launcher.context.page.answer.countValue = 0;
    const ai = driver(launcher);
    await ai.open("https://chat.deepseek.com/");

    await expect(ai.waitForAnswer(5, new AbortController().signal)).rejects.toMatchObject({
      code: "ADAPTER_TIMEOUT",
    });
  });

  it("honours an aborted signal while waiting", async () => {
    const launcher = new FakeLauncher();
    const ai = driver(launcher);
    await ai.open("https://chat.deepseek.com/");
    const controller = new AbortController();
    controller.abort();

    await expect(ai.waitForAnswer(1_000, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("fails closed when login appears while waiting", async () => {
    const launcher = new FakeLauncher();
    const ai = driver(launcher);
    await ai.open("https://chat.deepseek.com/");
    launcher.context.page.urlValue = "https://chat.deepseek.com/sign_in";

    await expect(ai.waitForAnswer(1_000, new AbortController().signal)).rejects.toMatchObject({
      code: "LOGIN_REQUIRED",
    });
  });

  it("rejects use before open and after close", async () => {
    const launcher = new FakeLauncher();
    const ai = driver(launcher);

    await expect(ai.fillPrompt("x")).rejects.toMatchObject({ code: "SITE_LAYOUT_CHANGED" });

    await ai.open("https://chat.deepseek.com/");
    await ai.close();
    await expect(ai.waitForAnswer(10, new AbortController().signal)).rejects.toMatchObject({
      code: "SITE_LAYOUT_CHANGED",
    });
    expect(launcher.context.closeCalls).toBe(1);
  });

  it("maps launcher failures to ADAPTER_NOT_CONFIGURED", async () => {
    const launcher = new FakeLauncher();
    launcher.launchError = new Error("browser missing");
    const ai = driver(launcher);

    await expect(ai.open("https://chat.deepseek.com/")).rejects.toMatchObject({
      code: "ADAPTER_NOT_CONFIGURED",
    });
  });

  it("validates the page URL and timing options", async () => {
    const launcher = new FakeLauncher();
    const ai = driver(launcher);

    await expect(ai.open("ftp://example.com")).rejects.toThrow(/http or https/u);
    await expect(ai.open("https://user:pass@example.com")).rejects.toThrow(/credentials/u);
    expect(() => new PlaywrightAiPageDriver({ profileDir: " ", launcher })).toThrow(
      /profile directory/u,
    );
    expect(
      () =>
        new PlaywrightAiPageDriver({
          answerStableMs: 0,
          launcher,
          profileDir: "data/test-ai-profile",
        }),
    ).toThrow(/positive/u);
  });
});
