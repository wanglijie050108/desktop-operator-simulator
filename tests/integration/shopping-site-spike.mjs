import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createShoppingProductAdapter } from "../../apps/control-server/dist/adapters/shopping-adapter-factory.js";
import { buildApp } from "../../apps/control-server/dist/app.js";
import { loadServerConfig } from "../../apps/control-server/dist/config.js";

const ITERATIONS = Number(process.env.SHOPPING_SPIKE_ITERATIONS ?? "20");
const INTER_ROUND_DELAY_MS = Number(process.env.SHOPPING_SPIKE_DELAY_MS ?? "1500");
const PASS_RATE = 0.9;
const COMMAND_PREFIX = "#助手";
const SENDER_ID = "shopping-spike-sender";
const CONVERSATION_ID = "shopping-spike-conversation";

if (!Number.isInteger(ITERATIONS) || ITERATIONS < 1) {
  throw new Error("SHOPPING_SPIKE_ITERATIONS must be a positive integer");
}
if (!Number.isFinite(INTER_ROUND_DELAY_MS) || INTER_ROUND_DELAY_MS < 0) {
  throw new Error("SHOPPING_SPIKE_DELAY_MS must be a non-negative number");
}

const FIXTURE_QUERIES = [
  { query: "蓝牙耳机", maxPrice: 300, candidateCount: 3, preferences: ["降噪"] },
  { query: "无线鼠标", maxPrice: 250, candidateCount: 3, preferences: ["静音", "办公"] },
  { query: "机械键盘", maxPrice: 300, candidateCount: 3, preferences: ["无线"] },
  { query: "保温杯", maxPrice: 250, candidateCount: 3, preferences: ["便携"] },
  { query: "台灯", maxPrice: 300, candidateCount: 3, preferences: ["护眼"] },
  { query: "充电宝", maxPrice: 250, candidateCount: 3, preferences: ["快充"] },
];

const REAL_QUERIES = [
  { query: "蓝牙耳机", maxPrice: 300, candidateCount: 3, preferences: ["降噪"] },
  { query: "无线鼠标", maxPrice: 200, candidateCount: 3, preferences: ["静音"] },
  { query: "机械键盘", maxPrice: 300, candidateCount: 3, preferences: ["无线"] },
  { query: "保温杯", maxPrice: 200, candidateCount: 3, preferences: ["便携"] },
  { query: "护眼台灯", maxPrice: 300, candidateCount: 3, preferences: ["学习"] },
  { query: "充电宝", maxPrice: 200, candidateCount: 3, preferences: ["快充"] },
  { query: "电动牙刷", maxPrice: 300, candidateCount: 3, preferences: ["静音"] },
  { query: "吹风机", maxPrice: 300, candidateCount: 3, preferences: ["速干"] },
  { query: "无线路由器", maxPrice: 300, candidateCount: 3, preferences: ["双频"] },
  { query: "移动硬盘", maxPrice: 600, candidateCount: 3, preferences: ["便携"] },
  { query: "咖啡机", maxPrice: 800, candidateCount: 3, preferences: ["家用"] },
  { query: "电热水壶", maxPrice: 200, candidateCount: 3, preferences: ["保温"] },
  { query: "双肩背包", maxPrice: 300, candidateCount: 3, preferences: ["通勤"] },
  { query: "笔记本支架", maxPrice: 150, candidateCount: 3, preferences: ["便携"] },
  { query: "固态硬盘", maxPrice: 600, candidateCount: 3, preferences: ["高速"] },
  { query: "加湿器", maxPrice: 250, candidateCount: 3, preferences: ["静音"] },
  { query: "体重秤", maxPrice: 150, candidateCount: 3, preferences: ["智能"] },
  { query: "蓝牙音箱", maxPrice: 300, candidateCount: 3, preferences: ["便携"] },
  { query: "空气炸锅", maxPrice: 500, candidateCount: 3, preferences: ["家用"] },
  { query: "U盘", maxPrice: 150, candidateCount: 3, preferences: ["高速"] },
];

const fixtureMode = process.env.SHOPPING_FIXTURE === "1";
const directory = await mkdtemp(join(tmpdir(), "hos-shopping-spike-"));
let fixtureServer;

if (fixtureMode) {
  const fixtureHtml = await readFile(
    new URL("../fixtures/shopping-page-fixture.html", import.meta.url),
    "utf8",
  );
  fixtureServer = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(fixtureHtml);
  });
  await new Promise((resolve, reject) => {
    fixtureServer.once("error", reject);
    fixtureServer.listen(0, "127.0.0.1", resolve);
  });
  const address = fixtureServer.address();
  if (address === null || typeof address === "string") {
    throw new Error("Shopping fixture server did not expose a TCP port");
  }
  process.env.SHOPPING_SITE = "suning";
  process.env.SHOPPING_URL = `http://127.0.0.1:${String(address.port)}/`;
  process.env.SHOPPING_PROFILE_DIR = join(directory, "fixture-profile");
  process.env.SHOPPING_HEADLESS = "true";
  process.env.SHOPPING_BYPASS_PROXY = "true";
  process.env.SHOPPING_TIMEOUT_MS = "30000";
  process.env.SHOPPING_ADAPTER_VERSION = "shopping-fixture-v1";
  process.env.ALLOWED_SHOPPING_DOMAINS = "suning.fixture.test";
} else {
  process.env.SHOPPING_SITE = process.env.SHOPPING_SITE ?? "suning";
  process.env.ALLOWED_SHOPPING_DOMAINS = process.env.ALLOWED_SHOPPING_DOMAINS ?? "suning.com";
  process.env.SHOPPING_PROFILE_DIR =
    process.env.SHOPPING_PROFILE_DIR ?? join(directory, "real-shopping-profile");
}

const config = loadServerConfig();
if (config.shopping === undefined) {
  throw new Error("SHOPPING_SITE or SHOPPING_URL is required for the shopping spike");
}

class RecordingChatReplyAdapter {
  constructor() {
    this.requests = [];
  }

  async send(request) {
    this.requests.push({
      conversationId: request.conversationId,
      taskId: request.taskId,
      text: request.text,
    });
  }
}

function isoNow() {
  return new Date().toISOString();
}

function percentile(sorted, percent) {
  const rank = Math.ceil((percent / 100) * sorted.length);
  return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1] ?? 0;
}

function durationSummary(durations) {
  if (durations.length === 0) {
    return { averageMs: 0, maxMs: 0, minMs: 0, p50Ms: 0, p95Ms: 0 };
  }
  const sorted = [...durations].sort((left, right) => left - right);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    averageMs: Math.round(total / sorted.length),
    maxMs: sorted[sorted.length - 1] ?? 0,
    minMs: sorted[0] ?? 0,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
  };
}

function taskErrorCode(task) {
  if (task?.result === null || task?.result === undefined) {
    return undefined;
  }
  if (typeof task.result !== "object" || !("errorCode" in task.result)) {
    return undefined;
  }
  return typeof task.result.errorCode === "string" ? task.result.errorCode : undefined;
}

function isAllowedHttpsUrl(rawUrl, allowedDomains) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") {
      return false;
    }
    return allowedDomains.some(
      (domain) => parsed.hostname === domain || parsed.hostname.endsWith(`.${domain}`),
    );
  } catch {
    return false;
  }
}

const artifactDirectory = join(directory, "artifacts");
await mkdir(artifactDirectory, { recursive: true });

const replies = new RecordingChatReplyAdapter();
const rawShoppingAdapter = createShoppingProductAdapter(config.shopping);
const auditedCandidatesByUrl = new Map();
let lastExtractedCount;

const shoppingAdapter = {
  open: (request) => rawShoppingAdapter.open(request),
  search: (request) => rawShoppingAdapter.search(request),
  extract: async (request) => {
    const result = await rawShoppingAdapter.extract(request);
    lastExtractedCount = result.candidates.length;
    for (const candidate of result.candidates) {
      if (
        auditedCandidatesByUrl.size < 100 &&
        typeof candidate === "object" &&
        candidate !== null &&
        typeof candidate.url === "string" &&
        !auditedCandidatesByUrl.has(candidate.url)
      ) {
        auditedCandidatesByUrl.set(candidate.url, {
          collectedAt: candidate.collectedAt,
          price: candidate.price,
          query: request.query,
          rating: candidate.rating,
          salesText: candidate.salesText,
          shopName: candidate.shopName,
          title: candidate.title,
          url: candidate.url,
        });
      }
    }
    return result;
  },
  close: () => rawShoppingAdapter.close(),
};

const app = await buildApp({
  allowedShoppingDomains: config.allowedShoppingDomains,
  artifactDir: artifactDirectory,
  chatReplyAdapter: replies,
  commandPrefix: COMMAND_PREFIX,
  databasePath: join(directory, "automation.db"),
  logger: false,
  productSearchAdapter: shoppingAdapter,
  trustedSenderIds: [SENDER_ID],
});

const queryPool = fixtureMode ? FIXTURE_QUERIES : REAL_QUERIES;
const startedAt = isoNow();
const startedMs = Date.now();
const runs = [];
const durations = [];
const errorCounts = new Map();
let blockedByAuth = false;
let budgetViolations = 0;

function replyRequestsFor(taskId) {
  if (taskId === undefined) {
    return 0;
  }
  return replies.requests.filter((request) => request.taskId === taskId).length;
}

try {
  for (let iteration = 1; iteration <= ITERATIONS; iteration += 1) {
    const spec = queryPool[(iteration - 1) % queryPool.length];
    const prefText = spec.preferences.length > 0 ? `，优先${spec.preferences.join("和")}` : "";
    const content = `${COMMAND_PREFIX} 搜索 ${String(spec.maxPrice)}元以内的${spec.query}，选${String(spec.candidateCount)}款${prefText}`;
    const message = {
      schemaVersion: "1.0",
      type: "chat.message.received",
      messageId: randomUUID(),
      timestamp: isoNow(),
      payload: {
        content,
        conversationId: CONVERSATION_ID,
        externalMessageId: `shopping-spike-${String(iteration)}-${randomUUID()}`,
        receivedAt: isoNow(),
        senderId: SENDER_ID,
        source: "WECHAT",
      },
    };

    lastExtractedCount = 0;
    const runStarted = Date.now();
    const handled = await app.assistantWorkflow.handleMessage(message);
    const taskId = handled.outcome === "TASK_CREATED" ? handled.taskId : undefined;
    const task = taskId === undefined ? undefined : app.assistantWorkflow.getTask(taskId);
    const durationMs = Math.max(0, Date.now() - runStarted);
    durations.push(durationMs);

    const errorCode = taskErrorCode(task);
    const products =
      task?.result !== null &&
      task?.result !== undefined &&
      typeof task.result === "object" &&
      "products" in task.result &&
      Array.isArray(task.result.products)
        ? task.result.products
        : [];
    const allWithinBudget = products.every(
      (product) => typeof product.price === "number" && product.price <= spec.maxPrice,
    );
    const allHttpsAllowedDomain = products.every(
      (product) =>
        typeof product.url === "string" &&
        isAllowedHttpsUrl(product.url, config.allowedShoppingDomains),
    );
    if (!allWithinBudget) {
      budgetViolations += 1;
    }

    const success =
      task?.state === "SUCCEEDED" &&
      products.length > 0 &&
      products.length <= spec.candidateCount &&
      allWithinBudget &&
      allHttpsAllowedDomain &&
      replyRequestsFor(taskId) === 1;

    if (!success) {
      const code = errorCode ?? task?.state ?? "TASK_NOT_CREATED";
      errorCounts.set(code, (errorCounts.get(code) ?? 0) + 1);
    }

    let diagnostics = null;
    if (!success) {
      try {
        diagnostics = (await rawShoppingAdapter.describeState()) ?? null;
      } catch {
        diagnostics = null;
      }
    }

    runs.push({
      allHttpsAllowedDomain,
      allWithinBudget,
      candidateCountExtracted: lastExtractedCount,
      diagnostics,
      durationMs,
      errorCode: errorCode ?? null,
      iteration,
      maxPrice: spec.maxPrice,
      query: spec.query,
      rankedCount: products.length,
      state: task?.state ?? null,
      success,
    });

    console.error(
      JSON.stringify({
        durationMs,
        errorCode: errorCode ?? null,
        extracted: lastExtractedCount,
        iteration,
        maxPrice: spec.maxPrice,
        query: spec.query,
        rankedCount: products.length,
        state: task?.state ?? null,
        success,
      }),
    );

    if (errorCode === "LOGIN_REQUIRED" || errorCode === "CAPTCHA_REQUIRED") {
      blockedByAuth = true;
      break;
    }

    if (iteration < ITERATIONS && INTER_ROUND_DELAY_MS > 0) {
      await new Promise((resolve) => setTimeout(resolve, INTER_ROUND_DELAY_MS));
    }
  }
} finally {
  await app.close();
  await shoppingAdapter.close();
  if (fixtureServer !== undefined) {
    await new Promise((resolve) => fixtureServer.close(() => resolve()));
  }
}

const auditedCandidates = [...auditedCandidatesByUrl.values()];
const structurallyValidAuditCount = auditedCandidates.filter(
  (candidate) =>
    typeof candidate.title === "string" &&
    candidate.title.trim().length > 0 &&
    candidate.title.length <= 200 &&
    typeof candidate.price === "number" &&
    Number.isFinite(candidate.price) &&
    candidate.price > 0 &&
    typeof candidate.url === "string" &&
    isAllowedHttpsUrl(candidate.url, config.allowedShoppingDomains) &&
    typeof candidate.collectedAt === "string",
).length;

const successCount = runs.filter((run) => run.success).length;
const successRate = successCount / ITERATIONS;
const report = {
  adapterVersion: config.shopping.adapterVersion,
  allowedDomains: config.allowedShoppingDomains,
  attemptedIterations: runs.length,
  blockedByAuth,
  budgetViolations,
  candidateAudit: {
    sampleCount: auditedCandidates.length,
    samples: auditedCandidates,
    structurallyValidCount: structurallyValidAuditCount,
  },
  duration: durationSummary(durations),
  errorCounts: Object.fromEntries([...errorCounts.entries()].sort()),
  finishedAt: isoNow(),
  mode: fixtureMode ? "fixture" : "real-site",
  passed:
    !blockedByAuth &&
    runs.length === ITERATIONS &&
    successRate >= PASS_RATE &&
    budgetViolations === 0,
  requestedIterations: ITERATIONS,
  runs,
  site: config.shopping.site,
  startedAt,
  successCount,
  successRate,
  targetHost: new URL(config.shopping.url).host,
  wallClockMs: Date.now() - startedMs,
};

const reportDirectory = join(process.cwd(), "data", "artifacts", "reports");
await mkdir(reportDirectory, { recursive: true });
const timestamp = report.finishedAt.replaceAll("-", "").replaceAll(":", "").replace("T", "-");
const reportPath = join(reportDirectory, `shopping-site-spike-${timestamp}.json`);
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
await rm(directory, { force: true, maxRetries: 10, recursive: true, retryDelay: 200 }).catch(
  () => undefined,
);

console.log(
  JSON.stringify({
    adapterVersion: report.adapterVersion,
    attemptedIterations: report.attemptedIterations,
    blockedByAuth: report.blockedByAuth,
    budgetViolations: report.budgetViolations,
    candidateAuditSamples: report.candidateAudit.sampleCount,
    durationP95Ms: report.duration.p95Ms,
    mode: report.mode,
    passed: report.passed,
    report: reportPath,
    requestedIterations: report.requestedIterations,
    site: report.site,
    successCount: report.successCount,
    successRate: report.successRate,
  }),
);
process.exitCode = report.passed ? 0 : 1;
