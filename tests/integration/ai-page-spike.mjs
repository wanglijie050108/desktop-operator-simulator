import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAiPageAdapter } from "../../apps/control-server/dist/adapters/ai-page-adapter-factory.js";
import { buildApp } from "../../apps/control-server/dist/app.js";
import { loadServerConfig } from "../../apps/control-server/dist/config.js";

const ITERATIONS = Number(process.env.AI_PAGE_SPIKE_ITERATIONS ?? "20");
const INTER_ROUND_DELAY_MS = Number(process.env.AI_PAGE_SPIKE_DELAY_MS ?? "1000");
const PASS_RATE = 0.9;
const COMMAND_PREFIX = "#助手";
const SENDER_ID = "ai-page-spike-sender";
const CONVERSATION_ID = "ai-page-spike-conversation";

if (!Number.isInteger(ITERATIONS) || ITERATIONS < 1) {
  throw new Error("AI_PAGE_SPIKE_ITERATIONS must be a positive integer");
}
if (!Number.isFinite(INTER_ROUND_DELAY_MS) || INTER_ROUND_DELAY_MS < 0) {
  throw new Error("AI_PAGE_SPIKE_DELAY_MS must be a non-negative number");
}

const fixtureMode = process.env.AI_PAGE_FIXTURE === "1";
const directory = await mkdtemp(join(tmpdir(), "hos-ai-page-spike-"));
let fixtureServer;
if (fixtureMode) {
  const fixtureHtml = await readFile(
    new URL("../fixtures/ai-page-fixture.html", import.meta.url),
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
    throw new Error("AI page fixture server did not expose a TCP port");
  }
  process.env.AI_PAGE_URL = `http://127.0.0.1:${String(address.port)}/`;
  process.env.AI_PAGE_PROFILE_DIR = join(directory, "fixture-profile");
  process.env.AI_PAGE_HEADLESS = "true";
  process.env.AI_PAGE_TIMEOUT_MS = "30000";
  process.env.AI_PAGE_ADAPTER_VERSION = "ai-page-fixture-v1";
}

const config = loadServerConfig();
if (config.aiPage === undefined) {
  throw new Error("AI_PAGE_URL is required for the AI page spike");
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

function answerHash(answer) {
  return createHash("sha256").update(answer).digest("hex");
}

function replyErrorCode(task) {
  if (task?.result === null || task?.result === undefined) {
    return undefined;
  }
  if (typeof task.result !== "object" || !("errorCode" in task.result)) {
    return undefined;
  }
  return typeof task.result.errorCode === "string" ? task.result.errorCode : undefined;
}

function answerText(task) {
  if (task?.result === null || task?.result === undefined) {
    return "";
  }
  if (typeof task.result !== "object" || !("answer" in task.result)) {
    return "";
  }
  return typeof task.result.answer === "string" ? task.result.answer : "";
}

const artifactDirectory = join(directory, "artifacts");
await mkdir(artifactDirectory, { recursive: true });

const replies = new RecordingChatReplyAdapter();
const aiAdapter = createAiPageAdapter(config.aiPage);
const app = await buildApp({
  aiAdapter,
  artifactDir: artifactDirectory,
  chatReplyAdapter: replies,
  commandPrefix: COMMAND_PREFIX,
  databasePath: join(directory, "automation.db"),
  logger: false,
  trustedSenderIds: [SENDER_ID],
});

const startedAt = isoNow();
const startedMs = Date.now();
const runs = [];
const durations = [];
const errorCounts = new Map();
let blockedByAuth = false;

try {
  for (let iteration = 1; iteration <= ITERATIONS; iteration += 1) {
    const marker = `HOS-AI-${String(iteration).padStart(2, "0")}`;
    const message = {
      schemaVersion: "1.0",
      type: "chat.message.received",
      messageId: randomUUID(),
      timestamp: isoNow(),
      payload: {
        content: `${COMMAND_PREFIX} 问AI：请只回复：${marker}`,
        conversationId: CONVERSATION_ID,
        externalMessageId: `ai-page-spike-${String(iteration)}-${randomUUID()}`,
        receivedAt: isoNow(),
        senderId: SENDER_ID,
        source: "WECHAT",
      },
    };

    const runStarted = Date.now();
    const handled = await app.aiQuestionWorkflow.handleMessage(message);
    const taskId = handled.outcome === "TASK_CREATED" ? handled.taskId : undefined;
    const task = taskId === undefined ? undefined : app.aiQuestionWorkflow.getTask(taskId);
    const durationMs = Math.max(0, Date.now() - runStarted);
    durations.push(durationMs);

    const answer = answerText(task);
    const markerObserved = answer.includes(marker);
    const errorCode = replyErrorCode(task);
    const success = task?.state === "SUCCEEDED" && replyRequestsFor(taskId) === 1;
    if (!success) {
      const code = errorCode ?? task?.state ?? "TASK_NOT_CREATED";
      errorCounts.set(code, (errorCounts.get(code) ?? 0) + 1);
    }
    let diagnostics = null;
    if (!success) {
      try {
        diagnostics = (await aiAdapter.describeState?.()) ?? null;
      } catch {
        diagnostics = null;
      }
    }
    runs.push({
      answerHash: answer === "" ? null : answerHash(answer),
      answerLength: answer.length,
      diagnostics,
      durationMs,
      errorCode: errorCode ?? null,
      iteration,
      markerObserved,
      state: task?.state ?? null,
      success,
    });

    console.error(
      JSON.stringify({
        answerLength: answer.length,
        durationMs,
        errorCode: errorCode ?? null,
        iteration,
        markerObserved,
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
  await aiAdapter.close();
  if (fixtureServer !== undefined) {
    await new Promise((resolve) => fixtureServer.close(() => resolve()));
  }
}

function replyRequestsFor(taskId) {
  if (taskId === undefined) {
    return 0;
  }
  return replies.requests.filter((request) => request.taskId === taskId).length;
}

const successCount = runs.filter((run) => run.success).length;
const successRate = successCount / ITERATIONS;
const report = {
  adapterVersion: config.aiPage.adapterVersion,
  attemptedIterations: runs.length,
  mode: fixtureMode ? "fixture" : "real-site",
  blockedByAuth,
  duration: durationSummary(durations),
  errorCounts: Object.fromEntries([...errorCounts.entries()].sort()),
  finishedAt: isoNow(),
  passed: !blockedByAuth && runs.length === ITERATIONS && successRate >= PASS_RATE,
  requestedIterations: ITERATIONS,
  runs,
  startedAt,
  successCount,
  successRate,
  targetHost: new URL(config.aiPage.url).host,
  wallClockMs: Date.now() - startedMs,
};

const reportDirectory = join(process.cwd(), "data", "artifacts", "reports");
await mkdir(reportDirectory, { recursive: true });
const timestamp = report.finishedAt.replaceAll("-", "").replaceAll(":", "").replace("T", "-");
const reportPath = join(reportDirectory, `ai-page-spike-${timestamp}.json`);
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
await rm(directory, { force: true, recursive: true });

console.log(
  JSON.stringify({
    adapterVersion: report.adapterVersion,
    attemptedIterations: report.attemptedIterations,
    blockedByAuth: report.blockedByAuth,
    mode: report.mode,
    passed: report.passed,
    report: reportPath,
    requestedIterations: report.requestedIterations,
    successCount: report.successCount,
    successRate: report.successRate,
  }),
);
process.exitCode = report.passed ? 0 : 1;
