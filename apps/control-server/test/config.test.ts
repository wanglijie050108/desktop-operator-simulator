import { describe, expect, it } from "vitest";

import { loadServerConfig } from "../src/config.js";

describe("server configuration", () => {
  it("uses loopback defaults", () => {
    expect(loadServerConfig({})).toStrictEqual({
      allowedShoppingDomains: [],
      artifactCleanupIntervalMs: 3_600_000,
      artifactDir: "./data/artifacts",
      artifactMaxBytes: 524_288_000,
      artifactRetentionDays: 7,
      commandPrefix: "#助手",
      databasePath: "./data/automation.db",
      enableDesktopChatReply: false,
      heartbeatIntervalMs: 5_000,
      host: "127.0.0.1",
      port: 7070,
      reaperIntervalMs: 10_000,
      trustedSenderIds: [],
    });
  });

  it.each(["127.0.0.1", "localhost", "::1"])("allows loopback host %s", (host) => {
    expect(loadServerConfig({ SERVER_HOST: host }).host).toBe(host);
  });

  it.each(["0.0.0.0", "192.168.1.20", "control-server.local"])(
    "rejects non-loopback host %s",
    (host) => {
      expect(() => loadServerConfig({ SERVER_HOST: host })).toThrow(
        "SERVER_HOST must resolve to the local machine until authentication is enabled",
      );
    },
  );

  it.each(["", "0", "-1", "1.5", "1e3", "65536", "not-a-port"])(
    "rejects invalid port %s",
    (port) => {
      expect(() => loadServerConfig({ SERVER_PORT: port })).toThrow(
        "SERVER_PORT must be an integer between 1 and 65535",
      );
    },
  );

  it.each([
    ["1", 1],
    ["7071", 7071],
    ["65535", 65_535],
  ])("parses valid port %s", (rawPort, expectedPort) => {
    expect(loadServerConfig({ SERVER_PORT: rawPort }).port).toBe(expectedPort);
  });

  it("accepts database and heartbeat overrides", () => {
    expect(
      loadServerConfig({
        AGENT_HEARTBEAT_INTERVAL_MS: "10000",
        DATABASE_PATH: "./data/test.db",
      }),
    ).toMatchObject({
      databasePath: "./data/test.db",
      heartbeatIntervalMs: 10_000,
    });
  });

  it("parses command policy configuration", () => {
    expect(
      loadServerConfig({
        COMMAND_PREFIX: "#bot",
        TRUSTED_SENDER_IDS: "sender-a, sender-b,sender-a",
      }),
    ).toMatchObject({
      commandPrefix: "#bot",
      trustedSenderIds: ["sender-a", "sender-b"],
    });
  });

  it("parses and deduplicates allowed shopping domains", () => {
    expect(
      loadServerConfig({
        ALLOWED_SHOPPING_DOMAINS: "shop.example, sub.shop.example,shop.example",
      }).allowedShoppingDomains,
    ).toStrictEqual(["shop.example", "sub.shop.example"]);
  });

  it.each([
    { COMMAND_PREFIX: "" },
    { COMMAND_PREFIX: " " },
    { COMMAND_PREFIX: "x".repeat(51) },
    { TRUSTED_SENDER_IDS: "x".repeat(201) },
    { ALLOWED_SHOPPING_DOMAINS: "https://shop.example" },
    { ALLOWED_SHOPPING_DOMAINS: "shop.example/path" },
  ])("rejects invalid command policy configuration", (environment) => {
    expect(() => loadServerConfig(environment)).toThrow();
  });

  it("rejects an empty database path", () => {
    expect(() => loadServerConfig({ DATABASE_PATH: " " })).toThrow(
      "DATABASE_PATH must not be empty",
    );
  });

  it.each(["", "999", "1e3", "60001", "invalid"])(
    "rejects invalid heartbeat interval %s",
    (interval) => {
      expect(() => loadServerConfig({ AGENT_HEARTBEAT_INTERVAL_MS: interval })).toThrow(
        "AGENT_HEARTBEAT_INTERVAL_MS must be between 1000 and 60000",
      );
    },
  );

  it("keeps the AI page adapter disabled when AI_PAGE_URL is absent", () => {
    expect(loadServerConfig({}).aiPage).toBeUndefined();
    expect(loadServerConfig({ AI_PAGE_URL: "   " }).aiPage).toBeUndefined();
  });

  it("parses AI page configuration with defaults", () => {
    expect(loadServerConfig({ AI_PAGE_URL: "https://chat.deepseek.com" }).aiPage).toStrictEqual({
      adapterVersion: "ai-page-playwright-v1",
      headless: true,
      profileDir: "./data/browser-profile/ai",
      timeoutMs: 60_000,
      url: "https://chat.deepseek.com/",
    });
  });

  it("parses AI page overrides", () => {
    expect(
      loadServerConfig({
        AI_PAGE_ADAPTER_VERSION: "ai-page-v2",
        AI_PAGE_HEADLESS: "false",
        AI_PAGE_PROFILE_DIR: "./data/profiles/deepseek",
        AI_PAGE_TIMEOUT_MS: "45000",
        AI_PAGE_URL: "https://chat.deepseek.com/",
      }).aiPage,
    ).toStrictEqual({
      adapterVersion: "ai-page-v2",
      headless: false,
      profileDir: "./data/profiles/deepseek",
      timeoutMs: 45_000,
      url: "https://chat.deepseek.com/",
    });
  });

  it("allows an http local AI fixture URL", () => {
    expect(loadServerConfig({ AI_PAGE_URL: "http://127.0.0.1:3000/ai" }).aiPage?.url).toBe(
      "http://127.0.0.1:3000/ai",
    );
  });

  it.each([
    [{ AI_PAGE_URL: "ftp://example.com" }, "http or https"],
    [{ AI_PAGE_URL: "not-a-url" }, "absolute URL"],
    [{ AI_PAGE_URL: "https://user:pass@example.com" }, "credentials"],
    [
      { AI_PAGE_PROFILE_DIR: " ", AI_PAGE_URL: "https://chat.deepseek.com/" },
      "AI_PAGE_PROFILE_DIR",
    ],
    [{ AI_PAGE_HEADLESS: "yes", AI_PAGE_URL: "https://chat.deepseek.com/" }, "AI_PAGE_HEADLESS"],
    [
      { AI_PAGE_TIMEOUT_MS: "90000", AI_PAGE_URL: "https://chat.deepseek.com/" },
      "between 1 and 89999",
    ],
    [{ AI_PAGE_TIMEOUT_MS: "0", AI_PAGE_URL: "https://chat.deepseek.com/" }, "positive integer"],
    [
      { AI_PAGE_ADAPTER_VERSION: " ", AI_PAGE_URL: "https://chat.deepseek.com/" },
      "AI_PAGE_ADAPTER_VERSION",
    ],
    [
      {
        AI_PAGE_ADAPTER_VERSION: "x".repeat(101),
        AI_PAGE_URL: "https://chat.deepseek.com/",
      },
      "AI_PAGE_ADAPTER_VERSION",
    ],
  ])("rejects invalid AI page configuration", (environment, message) => {
    expect(() => loadServerConfig(environment)).toThrow(message);
  });

  it("includes vision config only when VISION_API_BASE or LLM_API_BASE is present", () => {
    expect(loadServerConfig({}).vision).toBeUndefined();
    expect(
      loadServerConfig({
        LLM_API_BASE: "https://llm.example/v1",
        LLM_MODEL: "qwen-vl-plus",
      }).vision,
    ).toStrictEqual({
      apiBase: "https://llm.example/v1",
      defaultTimeoutMs: 45_000,
      model: "qwen-vl-plus",
    });
  });

  it("loads opt-in desktop chat reply and LLM AI question provider flags", () => {
    const defaults = loadServerConfig({});
    expect(defaults.enableDesktopChatReply).toBe(false);
    expect(defaults.aiLlm).toBeUndefined();

    const enabled = loadServerConfig({
      AI_QUESTION_PROVIDER: "llm",
      ENABLE_DESKTOP_CHAT_REPLY: "true",
      LLM_API_BASE: "https://llm.example/plan/v3",
      LLM_API_KEY: "secret",
      LLM_MODEL: "hy4-flash",
    });
    expect(enabled.enableDesktopChatReply).toBe(true);
    expect(enabled.aiLlm).toStrictEqual({
      apiBase: "https://llm.example/plan/v3",
      apiKey: "secret",
      model: "hy4-flash",
      timeoutMs: 45_000,
    });

    expect(() => loadServerConfig({ ENABLE_DESKTOP_CHAT_REPLY: "maybe" })).toThrow(
      "ENABLE_DESKTOP_CHAT_REPLY must be true or false",
    );
  });

  it("keeps shopping adapter disabled when SHOPPING_SITE and SHOPPING_URL are absent", () => {
    expect(loadServerConfig({}).shopping).toBeUndefined();
    expect(loadServerConfig({ SHOPPING_SITE: "  ", SHOPPING_URL: "  " }).shopping).toBeUndefined();
  });

  it("parses shopping site configuration with defaults and overrides", () => {
    expect(loadServerConfig({ SHOPPING_SITE: "SUNING" }).shopping).toStrictEqual({
      adapterVersion: "shopping-suning-playwright-v1",
      bypassProxy: true,
      headless: true,
      maxCandidates: 30,
      profileDir: "./data/browser-profile/shopping",
      site: "suning",
      timeoutMs: 60_000,
      url: "https://www.suning.com/",
    });

    expect(
      loadServerConfig({
        SHOPPING_ADAPTER_VERSION: "shopping-fixture-v1",
        SHOPPING_BYPASS_PROXY: "false",
        SHOPPING_HEADLESS: "false",
        SHOPPING_MAX_CANDIDATES: "20",
        SHOPPING_PROFILE_DIR: "./data/profiles/shop",
        SHOPPING_TIMEOUT_MS: "45000",
        SHOPPING_URL: "http://127.0.0.1:4100/shopping",
      }).shopping,
    ).toStrictEqual({
      adapterVersion: "shopping-fixture-v1",
      bypassProxy: false,
      headless: false,
      maxCandidates: 20,
      profileDir: "./data/profiles/shop",
      site: "suning",
      timeoutMs: 45_000,
      url: "http://127.0.0.1:4100/shopping",
    });
  });

  it.each([
    [{ SHOPPING_SITE: "unknown-site" }, "SHOPPING_SITE"],
    [{ SHOPPING_URL: "ftp://example.com" }, "http or https"],
    [{ SHOPPING_URL: "not-a-url" }, "absolute URL"],
    [{ SHOPPING_URL: "https://user:pass@www.suning.com/" }, "credentials"],
    [{ SHOPPING_PROFILE_DIR: " ", SHOPPING_SITE: "suning" }, "SHOPPING_PROFILE_DIR"],
    [{ SHOPPING_HEADLESS: "yes", SHOPPING_SITE: "suning" }, "SHOPPING_HEADLESS"],
    [{ SHOPPING_BYPASS_PROXY: "no", SHOPPING_SITE: "suning" }, "SHOPPING_BYPASS_PROXY"],
    [{ SHOPPING_TIMEOUT_MS: "120000", SHOPPING_SITE: "suning" }, "between 1 and 119999"],
    [{ SHOPPING_MAX_CANDIDATES: "101", SHOPPING_SITE: "suning" }, "between 1 and 100"],
    [{ SHOPPING_ADAPTER_VERSION: " ", SHOPPING_SITE: "suning" }, "SHOPPING_ADAPTER_VERSION"],
  ])("rejects invalid shopping configuration", (environment, message) => {
    expect(() => loadServerConfig(environment)).toThrow(message);
  });
});
