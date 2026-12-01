import { AdapterError } from "./adapter-error.js";
import {
  type AiQuestionAdapter,
  type AiQuestionRequest,
  type AiQuestionResult,
} from "./ai-question-adapter.js";
import type { AiPageDriver, AiPageState } from "./ai-page-driver.js";

/**
 * Real AI page adapter (M2 classic path).
 *
 * The adapter owns the control flow only: open the fixed page, detect login/captcha, submit
 * the question, wait for a stable answer. Browser mechanics live behind {@link AiPageDriver}
 * so the selector and completion logic can be unit-tested without a browser. It never
 * accepts an arbitrary URL from the user or model, never solves a captcha, and serializes
 * requests because one persistent page cannot answer two questions concurrently.
 */

export interface PlaywrightAiQuestionAdapterOptions {
  driver: AiPageDriver;
  now?: () => number;
  pageUrl: string;
  source?: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_SOURCE = "ai-page-playwright-v1";
const MAX_ANSWER_LENGTH = 3_500;

export class PlaywrightAiQuestionAdapter implements AiQuestionAdapter {
  private readonly driver: AiPageDriver;
  private readonly now: () => number;
  private readonly pageUrl: string;
  private readonly source: string;
  private readonly timeoutMs: number;
  private queue: Promise<void> = Promise.resolve();

  public constructor(options: PlaywrightAiQuestionAdapterOptions) {
    const url = new URL(options.pageUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error("AI page URL must use http or https");
    }
    if (url.username.length > 0 || url.password.length > 0) {
      throw new Error("AI page URL must not contain credentials");
    }

    this.driver = options.driver;
    this.now = options.now ?? Date.now;
    this.pageUrl = options.pageUrl;
    this.source = options.source ?? DEFAULT_SOURCE;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (this.timeoutMs < 1) {
      throw new Error("AI page timeout must be positive");
    }
    if (this.source.trim().length === 0) {
      throw new Error("AI page source must not be empty");
    }
  }

  public async ask(request: AiQuestionRequest): Promise<AiQuestionResult> {
    // Serialize all asks: the persistent page has one prompt and one answer stream.
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;

    try {
      if (request.signal.aborted) {
        throw new DOMException("AI page request was cancelled", "AbortError");
      }
      const startedAt = this.now();
      try {
        await this.driver.open(this.pageUrl);
        const blocking = await this.driver.detectBlockingState();
        if (blocking !== null) {
          throw new AdapterError(blocking, `AI page requires human intervention: ${blocking}`);
        }
        await this.driver.fillPrompt(request.question);
        await this.driver.submit();
        const answer = (await this.driver.waitForAnswer(this.timeoutMs, request.signal)).trim();
        if (answer.length === 0) {
          throw new AdapterError("SITE_LAYOUT_CHANGED", "AI page returned an empty answer");
        }
        if (answer.length > MAX_ANSWER_LENGTH) {
          throw new AdapterError("SITE_LAYOUT_CHANGED", "AI page answer exceeded the limit");
        }
        return {
          answer,
          durationMs: Math.max(0, Math.round(this.now() - startedAt)),
          source: this.source,
        };
      } catch (error) {
        if (error instanceof AdapterError || isAbortError(error)) {
          throw error;
        }
        throw new AdapterError("SITE_LAYOUT_CHANGED", "AI page interaction failed");
      }
    } finally {
      release();
    }
  }

  /** Best-effort, content-free page state for failure diagnostics. */
  public async describeState(): Promise<AiPageState | undefined> {
    return await this.driver.describeState?.();
  }

  public async close(): Promise<void> {
    await this.driver.close();
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
