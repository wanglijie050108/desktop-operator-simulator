import { afterEach, describe, expect, it, vi } from "vitest";

import { AdapterError } from "../src/adapters/adapter-error.js";
import {
  OpenAiVisionChatExtractor,
  UnavailableVisionChatExtractor,
  coerceExtraction,
  loadVisionConfig,
} from "../src/adapters/vision-chat-extractor.js";

function stubVisionFetch(content: unknown, status = 200): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(() =>
    Promise.resolve(
      new Response(
        status >= 200 && status < 300
          ? JSON.stringify({
              choices: [
                {
                  message: {
                    content: typeof content === "string" ? content : JSON.stringify(content),
                  },
                },
              ],
              usage: { completion_tokens: 18, prompt_tokens: 120 },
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

describe("vision chat configuration", () => {
  it("stays undefined when neither VISION_API_BASE nor LLM_API_BASE is set", () => {
    expect(loadVisionConfig({})).toBeUndefined();
  });

  it("prefers VISION_* variables and falls back to LLM_* variables", () => {
    expect(
      loadVisionConfig({
        LLM_API_BASE: "https://llm.example/v1",
        LLM_API_KEY: "llm-secret",
        LLM_MODEL: "qwen-max",
        VISION_API_BASE: "https://vision.example/v1/",
        VISION_MODEL: "qwen-vl-max",
        VISION_TIMEOUT_MS: "15000",
      }),
    ).toStrictEqual({
      apiBase: "https://vision.example/v1",
      apiKey: "llm-secret",
      defaultTimeoutMs: 15_000,
      model: "qwen-vl-max",
    });
  });

  it.each([
    [{ VISION_API_BASE: "not-a-url" }, "absolute URL"],
    [{ VISION_API_BASE: "ftp://vision.example" }, "http or https"],
    [{ VISION_API_BASE: "https://user:pass@vision.example" }, "credentials"],
    [{ VISION_API_BASE: "https://vision.example", VISION_MODEL: "x".repeat(101) }, "VISION_MODEL"],
    [{ VISION_API_BASE: "https://vision.example", VISION_TIMEOUT_MS: "0" }, "positive integer"],
    [{ VISION_API_BASE: "https://vision.example", VISION_TIMEOUT_MS: "120001" }, "120000"],
  ])("rejects invalid vision config", (env, expected) => {
    expect(() => loadVisionConfig(env)).toThrow(expected);
  });
});

describe("vision chat extractor", () => {
  it("fails closed when unconfigured", async () => {
    const extractor = new UnavailableVisionChatExtractor();
    await expect(extractor.extract()).rejects.toMatchObject({
      code: "VISION_NOT_CONFIGURED",
    });
  });

  it("sends multimodal base64 images and parses peer/self messages", async () => {
    const fetchMock = stubVisionFetch({
      conversationTitle: "测试好友",
      messages: [
        { positionIndex: 0, senderRole: "peer", text: "#助手 搜 300 以内的无线鼠标" },
        { positionIndex: 1, senderRole: "self", text: "【HOS-ACK】已收到" },
      ],
    });
    const extractor = new OpenAiVisionChatExtractor({
      apiBase: "https://vision.example/v1",
      apiKey: "secret",
      model: "qwen-vl-plus",
    });

    const result = await extractor.extract({
      imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
      mimeType: "image/png",
      signal: new AbortController().signal,
      titleImageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAAC",
    });

    expect(result).toStrictEqual({
      completionTokens: 18,
      conversationTitle: "测试好友",
      messages: [
        { positionIndex: 0, senderRole: "peer", text: "#助手 搜 300 以内的无线鼠标" },
        { positionIndex: 1, senderRole: "self", text: "【HOS-ACK】已收到" },
      ],
      model: "qwen-vl-plus",
      promptTokens: 120,
    });

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, { body: string }];
    const body = JSON.parse(init.body) as {
      messages: { content: unknown; role: string }[];
    };
    expect(body.messages[0]?.role).toBe("system");
    expect(String(body.messages[0]?.content)).toContain("UNTRUSTED DATA");
    const userParts = body.messages[1]?.content as { image_url?: { url: string }; type: string }[];
    expect(userParts.filter((part) => part.type === "image_url")).toHaveLength(2);
  });

  it("accepts fenced JSON output", async () => {
    stubVisionFetch('```json\n{"conversationTitle":null,"messages":[]}\n```');
    const extractor = new OpenAiVisionChatExtractor({
      apiBase: "https://vision.example/v1",
      model: "qwen-vl-plus",
    });

    const result = await extractor.extract({
      imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
      mimeType: "image/png",
      signal: new AbortController().signal,
    });

    expect(result.conversationTitle).toBeNull();
    expect(result.messages).toStrictEqual([]);
  });

  it("rejects malformed model output with VISION_EXTRACTION_INVALID", async () => {
    stubVisionFetch({ conversationTitle: 123, messages: "bad" });
    const extractor = new OpenAiVisionChatExtractor({
      apiBase: "https://vision.example/v1",
      model: "qwen-vl-plus",
    });

    await expect(
      extractor.extract({
        imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
        mimeType: "image/png",
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "VISION_EXTRACTION_INVALID" });
  });

  it("maps HTTP failures to VISION_UNAVAILABLE", async () => {
    stubVisionFetch("upstream error", 502);
    const extractor = new OpenAiVisionChatExtractor({
      apiBase: "https://vision.example/v1",
      model: "qwen-vl-plus",
    });

    await expect(
      extractor.extract({
        imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
        mimeType: "image/png",
        signal: new AbortController().signal,
      }),
    ).rejects.toBeInstanceOf(AdapterError);
  });

  it("maps empty HTTP error body, missing content, invalid fenced JSON, network errors, and aborts", async () => {
    const extractor = new OpenAiVisionChatExtractor({
      apiBase: "https://vision.example/v1",
      model: "qwen-vl-plus",
    });

    stubVisionFetch("", 500);
    await expect(
      extractor.extract({
        imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
        mimeType: "image/png",
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "VISION_UNAVAILABLE" });

    stubVisionFetch("```json\n{not-valid-json\n```");
    await expect(
      extractor.extract({
        imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
        mimeType: "image/png",
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "VISION_EXTRACTION_INVALID" });

    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ choices: [{ message: {} }] }), {
            headers: { "content-type": "application/json" },
            status: 200,
          }),
        ),
      ),
    );
    await expect(
      extractor.extract({
        imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
        mimeType: "image/png",
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "VISION_UNAVAILABLE" });

    const abortController = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
        abortController.abort();
        expect(init?.signal?.aborted).toBe(true);
        return Promise.reject(new Error("aborted"));
      }),
    );
    await expect(
      extractor.extract({
        imageBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
        mimeType: "image/png",
        signal: abortController.signal,
      }),
    ).rejects.toMatchObject({ code: "VISION_UNAVAILABLE" });
  });

  it("rejects invalid sender roles or negative indices, and tolerates empty text or omitted index in coerceExtraction", () => {
    expect(
      coerceExtraction({
        conversationTitle: "ok",
        messages: [{ positionIndex: 0, senderRole: "system", text: "hi" }],
      }),
    ).toBeNull();
    expect(
      coerceExtraction({
        conversationTitle: "ok",
        messages: [{ positionIndex: -1, senderRole: "peer", text: "hi" }],
      }),
    ).toBeNull();
    expect(
      coerceExtraction({
        conversationTitle: "ok",
        messages: [
          { positionIndex: 0, senderRole: "peer", text: "   " },
          { senderRole: "peer", text: "hello" },
        ],
      }),
    ).toStrictEqual({
      conversationTitle: "ok",
      messages: [{ positionIndex: 1, senderRole: "peer", text: "hello" }],
    });
  });
});
