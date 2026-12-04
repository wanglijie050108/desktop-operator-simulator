import { afterEach, describe, expect, it, vi } from "vitest";

import {
  loadOpenAiAiQuestionConfig,
  OpenAiAiQuestionAdapter,
} from "../src/adapters/openai-ai-question-adapter.js";

function stubChatFetch(content: unknown, status = 200): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(() =>
    Promise.resolve(
      new Response(
        status >= 200 && status < 300
          ? JSON.stringify({
              choices: [{ message: { content } }],
            })
          : String(content),
        { headers: { "content-type": "application/json" }, status },
      ),
    ),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenAiAiQuestionConfig", () => {
  it("stays undefined when AI_QUESTION_PROVIDER is unset or page", () => {
    expect(loadOpenAiAiQuestionConfig({})).toBeUndefined();
    expect(loadOpenAiAiQuestionConfig({ AI_QUESTION_PROVIDER: "page" })).toBeUndefined();
  });

  it("loads LLM config when AI_QUESTION_PROVIDER is llm", () => {
    expect(
      loadOpenAiAiQuestionConfig({
        AI_LLM_TIMEOUT_MS: "12000",
        AI_QUESTION_PROVIDER: "llm",
        LLM_API_BASE: "https://tokenhub.tencentmaas.com/plan/v3/",
        LLM_API_KEY: "secret-key",
        LLM_MODEL: "hy4-flash",
      }),
    ).toStrictEqual({
      apiBase: "https://tokenhub.tencentmaas.com/plan/v3",
      apiKey: "secret-key",
      model: "hy4-flash",
      timeoutMs: 12_000,
    });
  });

  it.each([
    [{ AI_QUESTION_PROVIDER: "unknown" }, "AI_QUESTION_PROVIDER must be page or llm"],
    [{ AI_QUESTION_PROVIDER: "llm" }, "LLM_API_BASE is required"],
    [{ AI_QUESTION_PROVIDER: "llm", LLM_API_BASE: "not-a-url" }, "absolute URL"],
    [{ AI_QUESTION_PROVIDER: "llm", LLM_API_BASE: "ftp://llm.example" }, "http or https"],
    [{ AI_QUESTION_PROVIDER: "llm", LLM_API_BASE: "https://u:p@llm.example" }, "credentials"],
    [
      {
        AI_QUESTION_PROVIDER: "llm",
        LLM_API_BASE: "https://llm.example/v1",
        LLM_MODEL: "x".repeat(101),
      },
      "LLM_MODEL",
    ],
    [
      {
        AI_LLM_TIMEOUT_MS: "0",
        AI_QUESTION_PROVIDER: "llm",
        LLM_API_BASE: "https://llm.example/v1",
      },
      "positive integer",
    ],
    [
      {
        AI_LLM_TIMEOUT_MS: "90000",
        AI_QUESTION_PROVIDER: "llm",
        LLM_API_BASE: "https://llm.example/v1",
      },
      "89999",
    ],
  ])("rejects invalid config %o", (env, message) => {
    expect(() => loadOpenAiAiQuestionConfig(env)).toThrow(message);
  });
});

describe("OpenAiAiQuestionAdapter", () => {
  it("calls chat/completions and returns trimmed answer with source and timing", async () => {
    const fetchMock = stubChatFetch("  无线鼠标推荐优先考虑轻量化与低延迟接收器。  ");
    const adapter = new OpenAiAiQuestionAdapter({
      apiBase: "https://llm.example/plan/v3/",
      apiKey: "secret",
      model: "hy4-flash",
    });

    const result = await adapter.ask({
      question: "推荐无线鼠标",
      signal: new AbortController().signal,
      taskId: "task-1",
    });

    expect(result.answer).toBe("无线鼠标推荐优先考虑轻量化与低延迟接收器。");
    expect(result.source).toBe("llm:hy4-flash");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://llm.example/plan/v3/chat/completions");
    expect(typeof init.body).toBe("string");
    expect(JSON.parse(init.body as string)).toMatchObject({
      messages: [{ role: "system" }, { content: "推荐无线鼠标", role: "user" }],
      model: "hy4-flash",
    });
  });

  it("truncates overly long answers to stay below workflow limit", async () => {
    stubChatFetch("字".repeat(3_400));
    const adapter = new OpenAiAiQuestionAdapter({
      apiBase: "https://llm.example/v1",
      model: "hy4-flash",
    });

    const result = await adapter.ask({
      question: "长回答测试",
      signal: new AbortController().signal,
      taskId: "task-2",
    });

    expect(result.answer).toHaveLength(3_000);
    expect(result.answer.endsWith("…")).toBe(true);
  });

  it("fails closed with SERVICE_UNAVAILABLE on HTTP or empty responses", async () => {
    stubChatFetch("upstream error", 502);
    const adapter = new OpenAiAiQuestionAdapter({
      apiBase: "https://llm.example/v1",
      model: "hy4-flash",
    });
    await expect(
      adapter.ask({ question: "q", signal: new AbortController().signal, taskId: "task-3" }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

    stubChatFetch("   ");
    await expect(
      adapter.ask({ question: "q", signal: new AbortController().signal, taskId: "task-4" }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("network down"))),
    );
    await expect(
      adapter.ask({ question: "q", signal: new AbortController().signal, taskId: "task-4b" }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ choices: [] }), {
            headers: { "content-type": "application/json" },
            status: 200,
          }),
        ),
      ),
    );
    await expect(
      adapter.ask({ question: "q", signal: new AbortController().signal, taskId: "task-4c" }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  });

  it("maps internal request timeout to SERVICE_UNAVAILABLE and propagates in-flight aborts", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }),
    );

    const timedAdapter = new OpenAiAiQuestionAdapter({
      apiBase: "https://llm.example/v1",
      model: "hy4-flash",
      timeoutMs: 15,
    });
    await expect(
      timedAdapter.ask({ question: "q", signal: new AbortController().signal, taskId: "task-t" }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

    const externalController = new AbortController();
    const normalAdapter = new OpenAiAiQuestionAdapter({
      apiBase: "https://llm.example/v1",
      model: "hy4-flash",
      timeoutMs: 5_000,
    });
    const pending = normalAdapter.ask({
      question: "q",
      signal: externalController.signal,
      taskId: "task-a",
    });
    setTimeout(() => externalController.abort(new DOMException("Cancelled", "AbortError")), 15);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("propagates external abort signals cleanly", async () => {
    const controller = new AbortController();
    controller.abort(new DOMException("Cancelled", "AbortError"));
    const adapter = new OpenAiAiQuestionAdapter({
      apiBase: "https://llm.example/v1",
      model: "hy4-flash",
    });

    await expect(
      adapter.ask({ question: "q", signal: controller.signal, taskId: "task-5" }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
