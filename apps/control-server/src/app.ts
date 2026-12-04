import { randomUUID } from "node:crypto";

import websocket from "@fastify/websocket";
import { AgentCapabilitySchema, AgentStatusSchema } from "@hos/contracts";
import { Type } from "@sinclair/typebox";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";

import {
  type AiQuestionAdapter,
  UnavailableAiQuestionAdapter,
} from "./adapters/ai-question-adapter.js";
import {
  type ChatReplyAdapter,
  UnavailableChatReplyAdapter,
} from "./adapters/chat-reply-adapter.js";
import { DesktopAgentChatReplyAdapter } from "./adapters/desktop-agent-chat-reply-adapter.js";
import {
  type ProductSearchAdapter,
  UnavailableProductSearchAdapter,
} from "./adapters/product-search-adapter.js";
import {
  UnavailableVisionChatExtractor,
  type VisionChatExtractor,
} from "./adapters/vision-chat-extractor.js";
import { AdapterError } from "./adapters/adapter-error.js";
import { AgentGateway } from "./application/agent-gateway.js";
import { AiQuestionWorkflow } from "./application/ai-question-workflow.js";
import { ArtifactCleanupService } from "./application/artifact-cleanup.js";
import { AssistantWorkflow } from "./application/assistant-workflow.js";
import {
  createDecisionDrivers,
  createDecisionStrategy,
  resolveDecisionLoopWiring,
  type DecisionLoopWiringEnvironment,
} from "./application/decision-loop-wiring.js";
import { ProductSearchWorkflow } from "./application/product-search-workflow.js";
import type {
  ProductSearchDecisionDrivers,
  ProductSearchDecisionStrategy,
} from "./application/product-search-decision-strategy.js";
import { StatisticsService } from "./application/statistics-service.js";
import { TaskReaper } from "./application/task-reaper.js";
import { AiQuestionCommandPolicy } from "./domain/ai-question-command.js";
import type { ProductSearchRequest } from "./domain/product-search-command.js";
import { redactError } from "./domain/redaction.js";
import { RetryPolicy } from "./domain/retry-policy.js";
import { AgentRepository } from "./infrastructure/database/agent-repository.js";
import { CommandRepository } from "./infrastructure/database/command-repository.js";
import { DecisionTraceRepository } from "./infrastructure/database/decision-trace-repository.js";
import { openDatabase } from "./infrastructure/database/database.js";
import { InboundMessageRepository } from "./infrastructure/database/inbound-message-repository.js";
import { TaskRepository, type TaskState } from "./infrastructure/database/task-repository.js";
import { TrustedSenderRepository } from "./infrastructure/database/trusted-sender-repository.js";

declare module "fastify" {
  interface FastifyInstance {
    agentGateway: AgentGateway;
    aiQuestionWorkflow: AiQuestionWorkflow;
    artifactCleanup: ArtifactCleanupService;
    assistantWorkflow: AssistantWorkflow;
    productSearchWorkflow: ProductSearchWorkflow;
    taskReaper: TaskReaper;
  }
}

const serviceVersion = "0.1.0";

const healthResponseSchema = Type.Object(
  {
    status: Type.Literal("ok"),
    version: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

const agentSchema = Type.Object(
  {
    id: Type.String({ format: "uuid" }),
    name: Type.String(),
    status: AgentStatusSchema,
    capabilities: Type.Array(AgentCapabilitySchema),
    lastSeenAt: Type.String({ format: "date-time" }),
    version: Type.String(),
  },
  { additionalProperties: false },
);

const acceptedResponseSchema = Type.Object(
  {
    accepted: Type.Literal(true),
    notifiedAgents: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const visionChatExtractRequestSchema = Type.Object(
  {
    imageBase64: Type.String({ maxLength: 1_500_000, minLength: 16 }),
    mimeType: Type.Union([Type.Literal("image/png"), Type.Literal("image/jpeg")]),
    titleImageBase64: Type.Optional(Type.String({ maxLength: 500_000, minLength: 16 })),
  },
  { additionalProperties: false },
);

const visionChatExtractResponseSchema = Type.Object(
  {
    completionTokens: Type.Integer({ minimum: 0 }),
    conversationTitle: Type.Union([Type.String(), Type.Null()]),
    messages: Type.Array(
      Type.Object(
        {
          positionIndex: Type.Integer({ minimum: 0 }),
          senderRole: Type.Union([Type.Literal("peer"), Type.Literal("self")]),
          text: Type.String({ minLength: 1 }),
        },
        { additionalProperties: false },
      ),
    ),
    model: Type.String(),
    promptTokens: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const taskStateSchema = Type.Union([
  Type.Literal("RECEIVED"),
  Type.Literal("PLANNED"),
  Type.Literal("WAITING_FOR_INPUT"),
  Type.Literal("RUNNING"),
  Type.Literal("WAITING_FOR_HUMAN"),
  Type.Literal("SUCCEEDED"),
  Type.Literal("FAILED"),
  Type.Literal("CANCELLED"),
  Type.Literal("REJECTED"),
  Type.Literal("INTERRUPTED"),
]);

const taskStepSchema = Type.Object(
  {
    id: Type.String({ format: "uuid" }),
    taskId: Type.String({ format: "uuid" }),
    sequence: Type.Integer({ minimum: 1 }),
    name: Type.String(),
    state: Type.Union([
      Type.Literal("PENDING"),
      Type.Literal("RUNNING"),
      Type.Literal("SUCCEEDED"),
      Type.Literal("FAILED"),
      Type.Literal("SKIPPED"),
    ]),
    attempt: Type.Integer({ minimum: 0 }),
    errorCode: Type.Union([Type.String(), Type.Null()]),
    artifactRefs: Type.Array(Type.Unknown()),
    startedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
    finishedAt: Type.Union([Type.String({ format: "date-time" }), Type.Null()]),
  },
  { additionalProperties: false },
);

const aiQuestionResultSchema = Type.Object(
  {
    answer: Type.String(),
    durationMs: Type.Integer({ minimum: 0 }),
    source: Type.String(),
  },
  { additionalProperties: false },
);

const productCandidateSchema = Type.Object(
  {
    attributes: Type.Record(Type.String(), Type.String()),
    collectedAt: Type.String({ format: "date-time" }),
    price: Type.Number({ exclusiveMinimum: 0 }),
    rank: Type.Integer({ minimum: 1, maximum: 3 }),
    rating: Type.Union([Type.Number({ minimum: 0, maximum: 5 }), Type.Null()]),
    salesText: Type.Union([Type.String(), Type.Null()]),
    score: Type.Number({ minimum: 0, maximum: 1 }),
    shopName: Type.Union([Type.String(), Type.Null()]),
    title: Type.String(),
    url: Type.String({ format: "uri" }),
  },
  { additionalProperties: false },
);

const productSearchResultSchema = Type.Object(
  {
    adapterVersion: Type.String(),
    collectedAt: Type.String({ format: "date-time" }),
    maxPrice: Type.Number({ exclusiveMinimum: 0 }),
    products: Type.Array(productCandidateSchema, { minItems: 1, maxItems: 3 }),
    query: Type.String(),
    source: Type.String(),
  },
  { additionalProperties: false },
);

const taskSourceSchema = Type.Literal("WECHAT");
const missingProductFieldsSchema = Type.Array(
  Type.Union([Type.Literal("query"), Type.Literal("maxPrice"), Type.Literal("candidateCount")]),
);
const taskRequestSchema = Type.Union([
  Type.Object(
    {
      conversationId: Type.String(),
      question: Type.String(),
      source: taskSourceSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      candidateCount: Type.Integer({ minimum: 1, maximum: 3 }),
      conversationId: Type.String(),
      maxPrice: Type.Number({ exclusiveMinimum: 0 }),
      preferences: Type.Array(Type.String(), { maxItems: 5 }),
      query: Type.String(),
      source: taskSourceSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      conversationId: Type.String(),
      missingFields: missingProductFieldsSchema,
      source: taskSourceSchema,
    },
    { additionalProperties: false },
  ),
]);

const taskErrorResultSchema = Type.Object(
  {
    errorCode: Type.String(),
    missingFields: Type.Optional(missingProductFieldsSchema),
  },
  { additionalProperties: false },
);

const taskSchema = Type.Object(
  {
    id: Type.String({ format: "uuid" }),
    shortCode: Type.String(),
    type: Type.Union([Type.Literal("AI_QUESTION"), Type.Literal("PRODUCT_SEARCH")]),
    state: taskStateSchema,
    request: taskRequestSchema,
    result: Type.Union([
      aiQuestionResultSchema,
      productSearchResultSchema,
      taskErrorResultSchema,
      Type.Null(),
    ]),
    policyVersion: Type.String(),
    createdAt: Type.String({ format: "date-time" }),
    updatedAt: Type.String({ format: "date-time" }),
    steps: Type.Array(taskStepSchema),
  },
  { additionalProperties: false },
);

/**
 * One recorded decision round (TRACE-01). `proposal` is the redacted structured proposal:
 * UI labels inside it were replaced by HMAC tokens upstream, so exposing the trace does not
 * expose what was on screen.
 */
const decisionTraceSchema = Type.Object(
  {
    id: Type.String({ format: "uuid" }),
    taskId: Type.String({ format: "uuid" }),
    round: Type.Integer({ minimum: 1 }),
    observationId: Type.Union([Type.String({ format: "uuid" }), Type.Null()]),
    model: Type.String(),
    proposal: Type.Union([Type.Null(), Type.Object({}, { additionalProperties: true })]),
    validationResult: Type.Union([Type.Literal("ACCEPTED"), Type.Literal("REJECTED")]),
    rejectionCode: Type.Union([Type.String(), Type.Null()]),
    actionType: Type.Union([Type.String(), Type.Null()]),
    commandId: Type.Union([Type.String({ format: "uuid" }), Type.Null()]),
    executionResult: Type.Union([
      Type.Literal("SUCCEEDED"),
      Type.Literal("FAILED"),
      Type.Literal("CANCELLED"),
      Type.Null(),
    ]),
    verifierPassed: Type.Boolean(),
    promptTokens: Type.Integer({ minimum: 0 }),
    completionTokens: Type.Integer({ minimum: 0 }),
    createdAt: Type.String({ format: "date-time" }),
  },
  { additionalProperties: false },
);

/**
 * Detail view only. The list endpoint stays lean because a trace array per task would make
 * a long task list quadratic in size.
 */
const taskDetailSchema = Type.Object(
  {
    ...taskSchema.properties,
    decisionTraces: Type.Array(decisionTraceSchema),
  },
  { additionalProperties: false },
);

const errorSchema = Type.Object(
  {
    code: Type.String(),
    message: Type.String(),
    requestId: Type.String({ format: "uuid" }),
  },
  { additionalProperties: false },
);

const durationSummarySchema = Type.Object(
  {
    averageMs: Type.Integer({ minimum: 0 }),
    count: Type.Integer({ minimum: 0 }),
    maxMs: Type.Integer({ minimum: 0 }),
    minMs: Type.Integer({ minimum: 0 }),
    p50Ms: Type.Integer({ minimum: 0 }),
    p95Ms: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const errorCountSchema = Type.Object(
  {
    code: Type.String(),
    count: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const taskSummarySchema = Type.Object(
  {
    completedCount: Type.Integer({ minimum: 0 }),
    duration: durationSummarySchema,
    errorDistribution: Type.Array(errorCountSchema),
    failedCount: Type.Integer({ minimum: 0 }),
    stateCounts: Type.Record(Type.String(), Type.Integer({ minimum: 0 })),
    succeededCount: Type.Integer({ minimum: 0 }),
    successRate: Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()]),
    terminalCount: Type.Integer({ minimum: 0 }),
    totalCount: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const statisticsReportSchema = Type.Object(
  {
    byType: Type.Object({
      AI_QUESTION: taskSummarySchema,
      PRODUCT_SEARCH: taskSummarySchema,
    }),
    generatedAt: Type.String({ format: "date-time" }),
    overall: taskSummarySchema,
    version: Type.String(),
  },
  { additionalProperties: false },
);

export interface BuildAppOptions {
  aiAdapter?: AiQuestionAdapter;
  allowedShoppingDomains?: readonly string[];
  artifactCleanupIntervalMs?: number;
  artifactDir?: string;
  artifactMaxBytes?: number;
  artifactRetentionDays?: number;
  chatReplyAdapter?: ChatReplyAdapter;
  commandPrefix?: string;
  commandTimeoutMs?: number;
  enableDesktopChatReply?: boolean;
  /** Environment used to assemble the opt-in decision loop. Omitted means: never enabled. */
  environment?: DecisionLoopWiringEnvironment;
  databasePath?: string;
  heartbeatIntervalMs?: number;
  logger?: FastifyServerOptions["logger"];
  now?: () => Date;
  productSearchAdapter?: ProductSearchAdapter;
  /** Opt-in Plan B decision-loop seam for GUI-driven product search. When both are present,
   *  the workflow routes open/search/extract through the loop instead of the classic adapter.
   *  Left undefined in the live app until real observation/execution adapters exist. */
  productSearchDecisionStrategy?: ProductSearchDecisionStrategy;
  /** Builds per-task drivers for the decision seam; see ProductSearchWorkflowOptions. */
  productSearchDecisionDrivers?: (
    request: ProductSearchRequest,
    taskId: string,
  ) => ProductSearchDecisionDrivers;
  reaperIntervalMs?: number;
  retry?: RetryPolicy;
  trustedSenderIds?: readonly string[];
  version?: string;
  visionExtractor?: VisionChatExtractor;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? false,
  });
  const database = openDatabase(options.databasePath ?? ":memory:");
  const agentRepository = new AgentRepository(database);
  const commandRepository = new CommandRepository(database);
  const decisionTraceRepository = new DecisionTraceRepository(database);
  const taskRepository = new TaskRepository(database);
  const inboundMessageRepository = new InboundMessageRepository(database);
  const trustedSenderRepository = new TrustedSenderRepository(database);
  const commandPrefix = options.commandPrefix ?? "#助手";
  const observedAt = (options.now ?? (() => new Date()))().toISOString();
  for (const senderId of options.trustedSenderIds ?? []) {
    trustedSenderRepository.add(senderId, observedAt);
  }
  const retryPolicy = options.retry ?? new RetryPolicy();
  const agentGateway = new AgentGateway(agentRepository, commandRepository, app.log, {
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 5_000,
    onChatMessage: async (message) => {
      await app.assistantWorkflow.handleMessage(message);
    },
    serverVersion: options.version ?? serviceVersion,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.commandTimeoutMs === undefined
      ? {}
      : { commandTimeoutMs: options.commandTimeoutMs }),
  });
  const chatReplyAdapter: ChatReplyAdapter =
    options.chatReplyAdapter ??
    (options.enableDesktopChatReply
      ? new DesktopAgentChatReplyAdapter(agentGateway)
      : new UnavailableChatReplyAdapter());
  const aiQuestionWorkflow = new AiQuestionWorkflow({
    aiAdapter: options.aiAdapter ?? new UnavailableAiQuestionAdapter(),
    chatReplyAdapter,
    inboundMessages: inboundMessageRepository,
    policy: new AiQuestionCommandPolicy({
      commandPrefix,
      isTrustedSender: (senderId) => trustedSenderRepository.isTrusted(senderId),
    }),
    retry: retryPolicy,
    tasks: taskRepository,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const productSearchWorkflowOptions: ConstructorParameters<typeof ProductSearchWorkflow>[0] = {
    allowedDomains: new Set(options.allowedShoppingDomains ?? []),
    chatReplyAdapter,
    productAdapter: options.productSearchAdapter ?? new UnavailableProductSearchAdapter(),
    retry: retryPolicy,
    tasks: taskRepository,
    ...(options.now === undefined ? {} : { now: options.now }),
  };
  // Explicit injection wins; otherwise the loop is assembled from the environment and stays
  // off unless DECISION_LOOP_ENABLED=true and every dependency is present.
  let decisionStrategy = options.productSearchDecisionStrategy;
  let decisionDrivers = options.productSearchDecisionDrivers;
  const environment = options.environment;
  if (decisionStrategy === undefined && environment !== undefined) {
    const wiring = resolveDecisionLoopWiring({
      allowedShoppingDomains: productSearchWorkflowOptions.allowedDomains,
      dispatcher: agentGateway,
      environment,
    });
    if (wiring.enabled) {
      app.log.info(
        { target: wiring.config.targetProcessName },
        "Decision loop enabled; product search may run in the GUI decision loop",
      );
      decisionStrategy = createDecisionStrategy(wiring, {
        environment,
        logger: app.log,
        // Persisted so the run can be audited and replayed (TRACE-01). The proposal stored
        // here already carries HMAC tokens instead of UI labels.
        onTrace: (trace) => {
          decisionTraceRepository.append(trace);
        },
      });
      decisionDrivers = (request, taskId) =>
        createDecisionDrivers(wiring, {
          allowedShoppingDomains: productSearchWorkflowOptions.allowedDomains,
          dispatcher: agentGateway,
          request,
          taskId,
        }).drivers;
    } else {
      app.log.info(
        { reason: wiring.reason },
        "Decision loop stays disabled; using the classic product search path",
      );
    }
  }
  if (decisionStrategy !== undefined) {
    productSearchWorkflowOptions.decisionStrategy = decisionStrategy;
  }
  if (decisionDrivers !== undefined) {
    productSearchWorkflowOptions.decisionDrivers = decisionDrivers;
  }
  const productSearchWorkflow = new ProductSearchWorkflow(productSearchWorkflowOptions);
  const assistantWorkflow = new AssistantWorkflow({
    aiPolicy: new AiQuestionCommandPolicy({
      commandPrefix,
      isTrustedSender: (senderId) => trustedSenderRepository.isTrusted(senderId),
    }),
    aiQuestionWorkflow,
    chatReplyAdapter,
    commandPrefix,
    inboundMessages: inboundMessageRepository,
    logger: app.log,
    productSearchWorkflow,
    tasks: taskRepository,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const taskReaper = new TaskReaper(taskRepository, assistantWorkflow, app.log, {
    intervalMs: options.reaperIntervalMs ?? 10_000,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const statisticsService = new StatisticsService(taskRepository);
  const visionExtractor = options.visionExtractor ?? new UnavailableVisionChatExtractor();
  const artifactCleanup = new ArtifactCleanupService({
    directory: options.artifactDir ?? "./data/artifacts",
    intervalMs: options.artifactCleanupIntervalMs ?? 3_600_000,
    ...(options.artifactMaxBytes === undefined ? {} : { maxTotalBytes: options.artifactMaxBytes }),
    ...(options.artifactRetentionDays === undefined
      ? {}
      : { maxAgeDays: options.artifactRetentionDays }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });

  app.decorate("agentGateway", agentGateway);
  app.decorate("aiQuestionWorkflow", aiQuestionWorkflow);
  app.decorate("artifactCleanup", artifactCleanup);
  app.decorate("assistantWorkflow", assistantWorkflow);
  app.decorate("productSearchWorkflow", productSearchWorkflow);
  app.decorate("taskReaper", taskReaper);

  app.addHook("onClose", () => {
    database.close();
  });

  await app.register(websocket);

  app.addHook("preClose", () => {
    taskReaper.close();
    artifactCleanup.close();
    agentGateway.close();
  });

  app.get(
    "/health",
    {
      schema: {
        response: {
          200: healthResponseSchema,
        },
      },
    },
    () => ({
      status: "ok" as const,
      version: options.version ?? serviceVersion,
    }),
  );

  app.get(
    "/api/v1/agents",
    {
      schema: {
        response: {
          200: Type.Array(agentSchema),
        },
      },
    },
    () => agentRepository.list(),
  );

  app.get<{ Querystring: { state?: TaskState } }>(
    "/api/v1/tasks",
    {
      schema: {
        querystring: Type.Object(
          { state: Type.Optional(taskStateSchema) },
          { additionalProperties: false },
        ),
        response: {
          200: Type.Array(taskSchema),
        },
      },
    },
    (request) => assistantWorkflow.listTasks(request.query.state),
  );

  app.get<{ Params: { taskId: string } }>(
    "/api/v1/tasks/:taskId",
    {
      schema: {
        params: Type.Object(
          { taskId: Type.String({ format: "uuid" }) },
          { additionalProperties: false },
        ),
        response: {
          200: taskDetailSchema,
          404: errorSchema,
        },
      },
    },
    (request, reply) => {
      const task = assistantWorkflow.getTask(request.params.taskId);
      if (task === undefined) {
        return reply.code(404).send({
          code: "TASK_NOT_FOUND",
          message: "Task was not found",
          requestId: randomUUID(),
        });
      }
      // Empty for classic-path tasks: the decision loop never ran, which is itself
      // information the operator needs in order not to misread the run.
      return { ...task, decisionTraces: decisionTraceRepository.listByTask(task.id) };
    },
  );

  app.post<{ Params: { taskId: string } }>(
    "/api/v1/tasks/:taskId/cancel",
    {
      schema: {
        params: Type.Object(
          { taskId: Type.String({ format: "uuid" }) },
          { additionalProperties: false },
        ),
        response: {
          202: taskSchema,
          404: errorSchema,
          409: errorSchema,
        },
      },
    },
    (request, reply) => {
      const result = assistantWorkflow.cancel(request.params.taskId);
      if (result === "NOT_FOUND") {
        return reply.code(404).send({
          code: "TASK_NOT_FOUND",
          message: "Task was not found",
          requestId: randomUUID(),
        });
      }
      if (result === "TERMINAL") {
        return reply.code(409).send({
          code: "TASK_TERMINAL",
          message: "Task is already terminal",
          requestId: randomUUID(),
        });
      }

      agentGateway.cancelTask(request.params.taskId);
      return reply.code(202).send(assistantWorkflow.getTask(request.params.taskId));
    },
  );

  app.post<{ Params: { taskId: string } }>(
    "/api/v1/tasks/:taskId/recover",
    {
      schema: {
        params: Type.Object(
          { taskId: Type.String({ format: "uuid" }) },
          { additionalProperties: false },
        ),
        response: {
          201: taskSchema,
          404: errorSchema,
          409: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await assistantWorkflow.recoverTask(request.params.taskId);
      if (result.outcome === "REJECTED") {
        const status = result.code === "TASK_NOT_FOUND" ? 404 : 409;
        return reply.code(status).send({
          code: result.code,
          message: "Task could not be recovered",
          requestId: randomUUID(),
        });
      }

      return reply.code(201).send(assistantWorkflow.getTask(result.taskId));
    },
  );

  app.get<{ Querystring: { from?: string; to?: string; type?: string } }>(
    "/api/v1/statistics",
    {
      schema: {
        querystring: Type.Object(
          {
            from: Type.Optional(Type.String({ format: "date-time" })),
            to: Type.Optional(Type.String({ format: "date-time" })),
            type: Type.Optional(
              Type.Union([Type.Literal("AI_QUESTION"), Type.Literal("PRODUCT_SEARCH")]),
            ),
          },
          { additionalProperties: false },
        ),
        response: {
          200: statisticsReportSchema,
        },
      },
    },
    (request) =>
      statisticsService.buildReport(
        {
          ...(request.query.from === undefined ? {} : { from: request.query.from }),
          ...(request.query.to === undefined ? {} : { to: request.query.to }),
          ...(request.query.type === undefined ? {} : { type: request.query.type }),
        },
        {
          generatedAt: (options.now ?? (() => new Date()))().toISOString(),
          version: options.version ?? serviceVersion,
        },
      ),
  );

  app.post(
    "/api/v1/system/emergency-stop",
    {
      schema: {
        response: {
          202: acceptedResponseSchema,
        },
      },
    },
    (_request, reply) => {
      const notifiedAgents = agentGateway.emergencyStop("Administrator emergency stop");
      return reply.code(202).send({ accepted: true, notifiedAgents });
    },
  );

  app.post<{
    Body: {
      imageBase64: string;
      mimeType: "image/png" | "image/jpeg";
      titleImageBase64?: string;
    };
  }>(
    "/api/v1/vision/chat-extract",
    {
      bodyLimit: 2 * 1024 * 1024,
      schema: {
        body: visionChatExtractRequestSchema,
        response: {
          200: visionChatExtractResponseSchema,
          502: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      try {
        const result = await visionExtractor.extract({
          imageBase64: request.body.imageBase64,
          mimeType: request.body.mimeType,
          signal: AbortSignal.timeout(30_000),
          ...(request.body.titleImageBase64 === undefined
            ? {}
            : { titleImageBase64: request.body.titleImageBase64 }),
        });
        const peerCount = result.messages.filter((item) => item.senderRole === "peer").length;
        app.log.info(
          {
            messageCount: result.messages.length,
            model: result.model,
            peerCount,
            selfCount: result.messages.length - peerCount,
          },
          "Vision chat extraction completed",
        );
        return result;
      } catch (error) {
        const code = error instanceof AdapterError ? error.code : "VISION_UNAVAILABLE";
        const statusCode = code === "VISION_EXTRACTION_INVALID" ? 502 : 503;
        app.log.warn({ errorCode: code }, "Vision chat extraction unavailable or rejected");
        return reply.code(statusCode).send({
          code,
          message:
            code === "VISION_NOT_CONFIGURED"
              ? "Multimodal vision extraction is not configured"
              : "Multimodal vision extraction failed",
          requestId: randomUUID(),
        });
      }
    },
  );

  app.get("/ws/agent", { websocket: true }, (socket) => {
    agentGateway.attach(socket);
  });

  // Reconcile state left by a previous process before accepting new work. Reaper and
  // artifact cleanup use unref'ed timers and do not block process shutdown.
  taskReaper.recoverInterruptedTasks();
  taskReaper.start();
  artifactCleanup.start();
  await artifactCleanup.runOnce().catch((error: unknown) => {
    app.log.warn({ error: redactError(error) }, "Artifact cleanup failed during startup");
  });

  return app;
}
