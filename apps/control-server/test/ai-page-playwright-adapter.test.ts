import { describe, expect, it } from "vitest";

import { AdapterError } from "../src/adapters/adapter-error.js";
import type { AiQuestionRequest } from "../src/adapters/ai-question-adapter.js";
import type {
  AiPageBlockingState,
  AiPageDriver,
  AiPageState,
} from "../src/adapters/ai-page-driver.js";
import { PlaywrightAiQuestionAdapter } from "../src/adapters/ai-page-playwright-adapter.js";

const PAGE_URL = "https://chat.deepseek.com/";
const TASK_ID = "66666666-6666-4666-8666-666666666666";

class FakeDriver implements AiPageDriver {
  public answer = "2";
  public blocking: AiPageBlockingState = null;
  public closeCalls = 0;
  public fillCalls = 0;
  public openCalls = 0;
  public submitCalls = 0;
  public waitDelayMs = 0;
  public waitError: Error | undefined;
  public active = 0;
  public maxActive = 0;

  public open(): Promise<void> {
    this.openCalls += 1;
    return Promise.resolve();
  }

  public detectBlockingState(): Promise<AiPageBlockingState> {
    return Promise.resolve(this.blocking);
  }

  public fillPrompt(): Promise<void> {
    this.fillCalls += 1;
    return Promise.resolve();
  }

  public submit(): Promise<void> {
    this.submitCalls += 1;
    return Promise.resolve();
  }

  public async waitForAnswer(): Promise<string> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await new Promise((resolve) => setTimeout(resolve, this.waitDelayMs));
      if (this.waitError !== undefined) {
        throw this.waitError;
      }
      return this.answer;
    } finally {
      this.active -= 1;
    }
  }

  public describeState(): Promise<AiPageState | undefined> {
    return Promise.resolve({
      hasCaptcha: false,
      hasLogin: false,
      hasPrompt: true,
      url: "https://chat.deepseek.com/",
    });
  }

  public close(): Promise<void> {
    this.closeCalls += 1;
    return Promise.resolve();
  }
}

function request(question = "1+1等于几？"): AiQuestionRequest {
  return {
    question,
    signal: new AbortController().signal,
    taskId: TASK_ID,
  };
}

function adapter(
  driver: FakeDriver,
  options: { now?: () => number; source?: string; timeoutMs?: number } = {},
): PlaywrightAiQuestionAdapter {
  return new PlaywrightAiQuestionAdapter({
    driver,
    pageUrl: PAGE_URL,
    ...options,
  });
}

describe("PlaywrightAiQuestionAdapter", () => {
  it("submits the question and returns the stable answer", async () => {
    const driver = new FakeDriver();
    driver.answer = "零信任要求持续验证每次访问。";
    const times = [100, 175];
    const ai = adapter(driver, { now: () => times.shift() ?? 175 });

    const result = await ai.ask(request("解释零信任"));

    expect(result).toStrictEqual({
      answer: "零信任要求持续验证每次访问。",
      durationMs: 75,
      source: "ai-page-playwright-v1",
    });
    expect(driver.openCalls).toBe(1);
    expect(driver.fillCalls).toBe(1);
    expect(driver.submitCalls).toBe(1);
  });

  it("rejects with LOGIN_REQUIRED before filling the prompt", async () => {
    const driver = new FakeDriver();
    driver.blocking = "LOGIN_REQUIRED";

    await expect(adapter(driver).ask(request())).rejects.toMatchObject({
      code: "LOGIN_REQUIRED",
    });
    expect(driver.fillCalls).toBe(0);
    expect(driver.submitCalls).toBe(0);
  });

  it("rejects with CAPTCHA_REQUIRED before filling the prompt", async () => {
    const driver = new FakeDriver();
    driver.blocking = "CAPTCHA_REQUIRED";

    await expect(adapter(driver).ask(request())).rejects.toMatchObject({
      code: "CAPTCHA_REQUIRED",
    });
    expect(driver.fillCalls).toBe(0);
  });

  it("rejects an empty answer as a layout failure", async () => {
    const driver = new FakeDriver();
    driver.answer = "   ";

    await expect(adapter(driver).ask(request())).rejects.toMatchObject({
      code: "SITE_LAYOUT_CHANGED",
    });
  });

  it("rejects an answer longer than the workflow limit", async () => {
    const driver = new FakeDriver();
    driver.answer = "a".repeat(3_501);

    await expect(adapter(driver).ask(request())).rejects.toMatchObject({
      code: "SITE_LAYOUT_CHANGED",
    });
  });

  it("propagates a driver AdapterError", async () => {
    const driver = new FakeDriver();
    driver.waitError = new AdapterError("ADAPTER_TIMEOUT", "answer timed out");

    await expect(adapter(driver).ask(request())).rejects.toMatchObject({
      code: "ADAPTER_TIMEOUT",
    });
  });

  it("maps an unexpected driver failure to SITE_LAYOUT_CHANGED", async () => {
    const driver = new FakeDriver();
    driver.waitError = new Error("private browser detail");

    await expect(adapter(driver).ask(request())).rejects.toMatchObject({
      code: "SITE_LAYOUT_CHANGED",
    });
  });

  it("rejects an already aborted request without opening the page", async () => {
    const driver = new FakeDriver();
    const controller = new AbortController();
    controller.abort();

    await expect(
      adapter(driver).ask({ ...request(), signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(driver.openCalls).toBe(0);
  });

  it("serializes concurrent asks on the single page", async () => {
    const driver = new FakeDriver();
    driver.waitDelayMs = 20;
    const ai = adapter(driver);

    await Promise.all([ai.ask(request("first")), ai.ask(request("second"))]);

    expect(driver.maxActive).toBe(1);
    expect(driver.openCalls).toBe(2);
  });

  it("exposes content-free page state for failure diagnostics", async () => {
    const driver = new FakeDriver();

    await expect(adapter(driver).describeState()).resolves.toStrictEqual({
      hasCaptcha: false,
      hasLogin: false,
      hasPrompt: true,
      url: "https://chat.deepseek.com/",
    });
  });

  it("closes the underlying driver", async () => {
    const driver = new FakeDriver();

    await adapter(driver).close();

    expect(driver.closeCalls).toBe(1);
  });

  it("validates constructor options", () => {
    const driver = new FakeDriver();

    expect(() => new PlaywrightAiQuestionAdapter({ driver, pageUrl: "ftp://example.com" })).toThrow(
      /http or https/u,
    );
    expect(
      () =>
        new PlaywrightAiQuestionAdapter({
          driver,
          pageUrl: "https://user:pass@example.com",
        }),
    ).toThrow(/credentials/u);
    expect(() => new PlaywrightAiQuestionAdapter({ driver, pageUrl: "not-a-url" })).toThrow();
    expect(
      () => new PlaywrightAiQuestionAdapter({ driver, pageUrl: PAGE_URL, timeoutMs: 0 }),
    ).toThrow(/positive/u);
    expect(
      () => new PlaywrightAiQuestionAdapter({ driver, pageUrl: PAGE_URL, source: "  " }),
    ).toThrow(/source/u);
  });
});
