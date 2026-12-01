import { describe, expect, it } from "vitest";

import { createAiPageAdapter } from "../src/adapters/ai-page-adapter-factory.js";
import type {
  AiPageBlockingState,
  AiPageDriver,
  PlaywrightAiPageDriverOptions,
} from "../src/adapters/ai-page-driver.js";
import { PlaywrightAiQuestionAdapter } from "../src/adapters/ai-page-playwright-adapter.js";
import type { AiPageConfig } from "../src/config.js";

const CONFIG: AiPageConfig = {
  adapterVersion: "ai-page-v2",
  headless: false,
  profileDir: "./data/profiles/deepseek",
  timeoutMs: 45_000,
  url: "https://chat.deepseek.com/",
};

class FakeDriver implements AiPageDriver {
  public answer = "工厂测试回答";
  public closeCalls = 0;
  public openCalls = 0;

  public open(): Promise<void> {
    this.openCalls += 1;
    return Promise.resolve();
  }

  public detectBlockingState(): Promise<AiPageBlockingState> {
    return Promise.resolve(null);
  }

  public fillPrompt(): Promise<void> {
    return Promise.resolve();
  }

  public submit(): Promise<void> {
    return Promise.resolve();
  }

  public waitForAnswer(): Promise<string> {
    return Promise.resolve(this.answer);
  }

  public close(): Promise<void> {
    this.closeCalls += 1;
    return Promise.resolve();
  }
}

describe("createAiPageAdapter", () => {
  it("passes the configured driver options and source to the adapter", async () => {
    let capturedOptions: PlaywrightAiPageDriverOptions | undefined;
    const driver = new FakeDriver();
    const adapter = createAiPageAdapter(CONFIG, (options) => {
      capturedOptions = options;
      return driver;
    });

    const result = await adapter.ask({
      question: "q",
      signal: new AbortController().signal,
      taskId: "66666666-6666-4666-8666-666666666666",
    });

    expect(capturedOptions).toStrictEqual({
      headless: false,
      profileDir: "./data/profiles/deepseek",
    });
    expect(result.source).toBe("ai-page-v2");
    expect(result.answer).toBe("工厂测试回答");
    expect(driver.openCalls).toBe(1);
  });

  it("creates a Playwright-backed adapter by default", () => {
    const adapter = createAiPageAdapter(CONFIG);

    expect(adapter).toBeInstanceOf(PlaywrightAiQuestionAdapter);
  });
});
