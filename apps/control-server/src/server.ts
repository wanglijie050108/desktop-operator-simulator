import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createAiPageAdapter } from "./adapters/ai-page-adapter-factory.js";
import type { AiQuestionAdapter } from "./adapters/ai-question-adapter.js";
import { OpenAiAiQuestionAdapter } from "./adapters/openai-ai-question-adapter.js";
import type { ProductSearchAdapter } from "./adapters/product-search-adapter.js";
import { createShoppingProductAdapter } from "./adapters/shopping-adapter-factory.js";
import {
  OpenAiVisionChatExtractor,
  type VisionChatExtractor,
} from "./adapters/vision-chat-extractor.js";
import { buildApp } from "./app.js";
import { loadServerConfig } from "./config.js";

if (process.env.HOS_DISABLE_DOTENV !== "1") {
  const envPath = fileURLToPath(new URL("../../../.env", import.meta.url));
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
}

try {
  const config = loadServerConfig();
  const aiAdapter: AiQuestionAdapter | undefined =
    config.aiLlm !== undefined
      ? new OpenAiAiQuestionAdapter(config.aiLlm)
      : config.aiPage !== undefined
        ? createAiPageAdapter(config.aiPage)
        : undefined;
  const productSearchAdapter: ProductSearchAdapter | undefined =
    config.shopping === undefined ? undefined : createShoppingProductAdapter(config.shopping);
  const visionExtractor: VisionChatExtractor | undefined =
    config.vision === undefined ? undefined : new OpenAiVisionChatExtractor(config.vision);
  const app = await buildApp({
    ...(aiAdapter === undefined ? {} : { aiAdapter }),
    ...(productSearchAdapter === undefined ? {} : { productSearchAdapter }),
    ...(visionExtractor === undefined ? {} : { visionExtractor }),
    allowedShoppingDomains: config.allowedShoppingDomains,
    artifactCleanupIntervalMs: config.artifactCleanupIntervalMs,
    artifactDir: config.artifactDir,
    artifactMaxBytes: config.artifactMaxBytes,
    artifactRetentionDays: config.artifactRetentionDays,
    commandPrefix: config.commandPrefix,
    databasePath: config.databasePath,
    enableDesktopChatReply: config.enableDesktopChatReply,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    logger: true,
    reaperIntervalMs: config.reaperIntervalMs,
    trustedSenderIds: config.trustedSenderIds,
  });

  async function shutdown(signal: NodeJS.Signals): Promise<void> {
    app.log.info({ signal }, "Stopping control server");
    try {
      await app.close();
    } finally {
      await aiAdapter?.close?.();
      await productSearchAdapter?.close?.();
    }
  }

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  await app.listen({ host: config.host, port: config.port });
} catch (error) {
  const errorMessage = error instanceof Error ? error.message : "Unknown startup error";
  console.error(
    JSON.stringify({
      level: "error",
      message: "Failed to start control server",
      error: errorMessage,
    }),
  );
  process.exitCode = 1;
}
