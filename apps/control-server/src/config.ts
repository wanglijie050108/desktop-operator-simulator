import {
  loadOpenAiAiQuestionConfig,
  type OpenAiAiQuestionConfig,
} from "./adapters/openai-ai-question-adapter.js";
import { loadVisionConfig, type VisionChatConfig } from "./adapters/vision-chat-extractor.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 7070;
const LOOPBACK_HOSTS = new Set([DEFAULT_HOST, "localhost", "::1"]);
const DEFAULT_AI_PAGE_PROFILE_DIR = "./data/browser-profile/ai";
const DEFAULT_AI_PAGE_TIMEOUT_MS = 60_000;
const MAXIMUM_AI_PAGE_TIMEOUT_MS = 89_999;
const DEFAULT_AI_PAGE_ADAPTER_VERSION = "ai-page-playwright-v1";

export interface AiPageConfig {
  adapterVersion: string;
  headless: boolean;
  profileDir: string;
  timeoutMs: number;
  url: string;
}

export interface ServerConfig {
  aiLlm?: OpenAiAiQuestionConfig;
  aiPage?: AiPageConfig;
  allowedShoppingDomains: string[];
  artifactCleanupIntervalMs: number;
  artifactDir: string;
  artifactMaxBytes: number;
  artifactRetentionDays: number;
  commandPrefix: string;
  databasePath: string;
  enableDesktopChatReply: boolean;
  heartbeatIntervalMs: number;
  host: string;
  port: number;
  reaperIntervalMs: number;
  trustedSenderIds: string[];
  vision?: VisionChatConfig;
}

export function loadServerConfig(environment: NodeJS.ProcessEnv = process.env): ServerConfig {
  const host = environment.SERVER_HOST ?? DEFAULT_HOST;
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      "SERVER_HOST must resolve to the local machine until authentication is enabled",
    );
  }

  const rawPort = environment.SERVER_PORT;
  if (rawPort !== undefined && !/^[1-9]\d*$/.test(rawPort)) {
    throw new Error("SERVER_PORT must be an integer between 1 and 65535");
  }

  const port = rawPort === undefined ? DEFAULT_PORT : Number(rawPort);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error("SERVER_PORT must be an integer between 1 and 65535");
  }

  const databasePath = environment.DATABASE_PATH ?? "./data/automation.db";
  if (databasePath.trim().length === 0) {
    throw new Error("DATABASE_PATH must not be empty");
  }

  const commandPrefix = environment.COMMAND_PREFIX ?? "#助手";
  if (commandPrefix.trim().length === 0 || commandPrefix.length > 50) {
    throw new Error("COMMAND_PREFIX must contain between 1 and 50 characters");
  }

  const trustedSenderIds = (environment.TRUSTED_SENDER_IDS ?? "")
    .split(",")
    .map((senderId) => senderId.trim())
    .filter((senderId) => senderId.length > 0);
  if (trustedSenderIds.some((senderId) => senderId.length > 200)) {
    throw new Error("TRUSTED_SENDER_IDS entries must not exceed 200 characters");
  }

  const allowedShoppingDomains = (environment.ALLOWED_SHOPPING_DOMAINS ?? "")
    .split(",")
    .map((domain) => domain.trim().toLowerCase())
    .filter((domain) => domain.length > 0);
  if (
    allowedShoppingDomains.some(
      (domain) =>
        domain.length > 253 ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(
          domain,
        ),
    )
  ) {
    throw new Error("ALLOWED_SHOPPING_DOMAINS must contain comma-separated hostnames");
  }

  const rawHeartbeatInterval = environment.AGENT_HEARTBEAT_INTERVAL_MS;
  if (rawHeartbeatInterval !== undefined && !/^[1-9]\d*$/.test(rawHeartbeatInterval)) {
    throw new Error("AGENT_HEARTBEAT_INTERVAL_MS must be between 1000 and 60000");
  }

  const heartbeatIntervalMs =
    rawHeartbeatInterval === undefined ? 5_000 : Number(rawHeartbeatInterval);
  if (
    !Number.isSafeInteger(heartbeatIntervalMs) ||
    heartbeatIntervalMs < 1_000 ||
    heartbeatIntervalMs > 60_000
  ) {
    throw new Error("AGENT_HEARTBEAT_INTERVAL_MS must be between 1000 and 60000");
  }

  const artifactDir = environment.ARTIFACT_DIR ?? "./data/artifacts";
  if (artifactDir.trim().length === 0) {
    throw new Error("ARTIFACT_DIR must not be empty");
  }

  const artifactRetentionDays = readOptionalInteger(
    environment.ARTIFACT_RETENTION_DAYS,
    7,
    "ARTIFACT_RETENTION_DAYS",
  );
  if (artifactRetentionDays < 1 || artifactRetentionDays > 365) {
    throw new Error("ARTIFACT_RETENTION_DAYS must be between 1 and 365");
  }

  const artifactMaxBytes = readOptionalInteger(
    environment.ARTIFACT_MAX_BYTES,
    500 * 1024 * 1024,
    "ARTIFACT_MAX_BYTES",
  );
  if (artifactMaxBytes < 1_024) {
    throw new Error("ARTIFACT_MAX_BYTES must be at least 1024");
  }

  const artifactCleanupIntervalMs = readOptionalInteger(
    environment.ARTIFACT_CLEANUP_INTERVAL_MS,
    3_600_000,
    "ARTIFACT_CLEANUP_INTERVAL_MS",
  );
  if (artifactCleanupIntervalMs < 10_000) {
    throw new Error("ARTIFACT_CLEANUP_INTERVAL_MS must be at least 10000");
  }

  const reaperIntervalMs = readOptionalInteger(
    environment.TASK_REAPER_INTERVAL_MS,
    10_000,
    "TASK_REAPER_INTERVAL_MS",
  );
  if (reaperIntervalMs < 1_000) {
    throw new Error("TASK_REAPER_INTERVAL_MS must be at least 1000");
  }

  const aiLlm = loadOpenAiAiQuestionConfig(environment);
  const aiPage = loadAiPageConfig(environment);
  const enableDesktopChatReply = readOptionalBoolean(
    environment.ENABLE_DESKTOP_CHAT_REPLY,
    false,
    "ENABLE_DESKTOP_CHAT_REPLY",
  );
  const vision = loadVisionConfig(environment);
  return {
    ...(aiLlm === undefined ? {} : { aiLlm }),
    ...(aiPage === undefined ? {} : { aiPage }),
    allowedShoppingDomains: [...new Set(allowedShoppingDomains)],
    artifactCleanupIntervalMs,
    artifactDir,
    artifactMaxBytes,
    artifactRetentionDays,
    commandPrefix,
    databasePath,
    enableDesktopChatReply,
    heartbeatIntervalMs,
    host,
    port,
    reaperIntervalMs,
    trustedSenderIds: [...new Set(trustedSenderIds)],
    ...(vision === undefined ? {} : { vision }),
  };
}

function loadAiPageConfig(environment: NodeJS.ProcessEnv): AiPageConfig | undefined {
  const rawUrl = environment.AI_PAGE_URL?.trim();
  if (rawUrl === undefined || rawUrl === "") {
    return undefined;
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("AI_PAGE_URL must be an absolute URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("AI_PAGE_URL must use http or https");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new Error("AI_PAGE_URL must not contain credentials");
  }

  const rawProfileDir = environment.AI_PAGE_PROFILE_DIR;
  const profileDir =
    rawProfileDir === undefined ? DEFAULT_AI_PAGE_PROFILE_DIR : rawProfileDir.trim();
  if (profileDir.length === 0) {
    throw new Error("AI_PAGE_PROFILE_DIR must not be empty");
  }

  const headless = readOptionalBoolean(environment.AI_PAGE_HEADLESS, true, "AI_PAGE_HEADLESS");
  const timeoutMs = readOptionalInteger(
    environment.AI_PAGE_TIMEOUT_MS,
    DEFAULT_AI_PAGE_TIMEOUT_MS,
    "AI_PAGE_TIMEOUT_MS",
  );
  if (timeoutMs < 1 || timeoutMs > MAXIMUM_AI_PAGE_TIMEOUT_MS) {
    throw new Error(
      `AI_PAGE_TIMEOUT_MS must be between 1 and ${String(MAXIMUM_AI_PAGE_TIMEOUT_MS)}`,
    );
  }

  const adapterVersion = (
    environment.AI_PAGE_ADAPTER_VERSION ?? DEFAULT_AI_PAGE_ADAPTER_VERSION
  ).trim();
  if (adapterVersion.length === 0 || adapterVersion.length > 100) {
    throw new Error("AI_PAGE_ADAPTER_VERSION must contain between 1 and 100 characters");
  }

  return {
    adapterVersion,
    headless,
    profileDir,
    timeoutMs,
    url: url.toString(),
  };
}

function readOptionalBoolean(
  rawValue: string | undefined,
  defaultValue: boolean,
  name: string,
): boolean {
  if (rawValue === undefined) {
    return defaultValue;
  }
  const normalized = rawValue.trim().toLowerCase();
  if (normalized === "true") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  throw new Error(`${name} must be true or false`);
}

function readOptionalInteger(
  rawValue: string | undefined,
  defaultValue: number,
  name: string,
): number {
  if (rawValue === undefined) {
    return defaultValue;
  }
  if (!/^[1-9]\d*$/.test(rawValue)) {
    throw new Error(`${name} must be a positive integer`);
  }
  return Number(rawValue);
}
