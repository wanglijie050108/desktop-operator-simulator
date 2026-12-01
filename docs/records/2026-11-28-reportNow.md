# reportNow — desktop-operator-simulator 现状总结报告

> 后续变更提示（2026-11-30）：M1 两小时稳定性已通过；微信接收校准、观察动作策略
> 缺口与文档一致性也已有后续提交/改动，最新事实以 `docs/08` 与 `changelog/` 为准。

- 报告日期：2026-11-28
- 代码基线：`main` 分支，最新提交 `ed915f3`（2026-11-27，合并 `feature/pywinauto1`）
- 工作区状态：干净（`git status --short --branch` 仅显示 `## main...origin/main`）
- 阅读范围：仓库全部文档（`docs/01`–`docs/14`）、两份 Skill、`README`/`AGENTS`、全部 changelog、根与子包配置、CI、Control Server / Python Agent / Operator Web / contracts 的主要源码与测试结构、Spike 工具文件头与管理台测试
- 验证口径：本报告为**只读分析**；仓库当前未安装 `node_modules` 与 Python 虚拟环境，本轮**未重新执行** `npm run check` 或实机 Spike。报告中的通过数字均来自仓库内已有记录，并标注来源。

---

## 0. 一句话结论

**工程骨架、协议契约、安全边界与“模拟闭环”已经相当完整，M1–M5 的跨平台可开发部分基本完成；但真实业务闭环尚未打通。** 当前只有“记事本基础操作 20/20、鼠标 19/20、微信发送 + 读回 20/20”三类 Windows 实机证据；微信**接收**、AI 网页问答、购物站点查询、全链路 E2E、两小时/八小时稳定性均未验证。方案 B（LLM 决策循环）已有可跨平台运行的代码切片，但默认关闭，真实桌面/真实模型链路未跑通。因此：**中期报告可以如实交付，项目尚不具备最终验收条件。**

---

## 1. 项目目标与不可逾越的边界

### 1.1 产品北极星（`.trae/skills/product-target/SKILL.md`）

> 用一台电脑作为代理人，在电脑上安装聊天工具、购物工具和 AI 提问平台。用户用另一台电脑或手机向聊天工具发出购物指令，代理人电脑实现根据接收到的指令，向 AI 咨询，然后完成购物查询，将最优结果返回给用户。

必须保持的闭环：

```text
远程指令 → 聊天工具入口 → Python Desktop Agent 上报
  → Control Server 策略/去重 → 创建任务
  → 决策循环：观察 → 向 AI 咨询(提议动作) → 五重校验 → desktop.command 下发
  → 购物工具执行查询/比较 → verifier 判定
  → 排序出最优结果 → 经聊天工具回复用户（管理台可看轨迹、可急停）
```

### 1.2 安全红线（两份 Skill 与 `docs/01`/`docs/06`）

- 永不实现：支付、转账、下单确认、凭据/Cookie 提取、验证码或风控绕过、任意脚本/代码执行、跨进程读写他人进程内存（微信热激活路线）。
- LLM 只**提议**白名单动作，不产生代码、脚本、文件路径、URL 跳转或直发用户的文本；任务成功由**确定性 verifier** 判定，不由模型自述。
- 观察内容（网页、聊天正文、控件 Name）一律按**不可信数据**处理，提示注入是一等威胁；防线为“分隔符标记 + LLM 无执行权 + 动作白名单 + 双重策略 + 禁止动作清单”，不依赖提示词措辞。
- 一切桌面输入仍经 `desktop.command` 下发，Server/Agent 双重策略校验与幂等继续生效。
- 购物只覆盖查询、比较与推荐，不执行支付。

---

## 2. 仓库全貌

### 2.1 Monorepo 结构

```text
apps/
  control-server/        Node.js 24 + Fastify + TypeScript：任务/策略/决策/持久化事实源
  desktop-agent-python/  Python 3.11 + pywinauto：唯一 Desktop Agent（C# 已移除，ADR-009）
  operator-web/          Vue 3 + Vite + Pinia：任务监控/执行节点/统计看板三视图
packages/
  contracts/             TypeBox 运行时 Schema + TypeScript 类型（WebSocket 1.0）
contracts/
  openapi.yaml           HTTP API 契约
  fixtures/websocket-v1/ Node/Python 共用 WebSocket 测试夹具
docs/                    01 需求 ~ 14 方案 B 设计
changelog/               提交时工作记录（规范见 changelog/README.md）
tests/integration/       真实 Node/Python 进程的 M1 注册/重连/急停集成测试
```

### 2.2 技术栈与规模

| 区域 | 技术 |
|---|---|
| 桌面代理 | Python 3.11、pywinauto 0.6.9、websockets 17、pydantic 2 |
| 决策层 | OpenAI 兼容 HTTP API，内置 `fetch`（ADR-010 D9：不新增 npm 包） |
| 控制服务 | Fastify 5、WebSocket、TypeBox、SQLite + Drizzle ORM + better-sqlite3 |
| 管理台 | Vue 3.5、Vite 8、Pinia 4、Lucide 图标 |
| 测试 | Vitest（Node/Python 契约）、pytest（Python，覆盖率门槛 90%）、Playwright（管理台） |
| 工程化 | npm workspaces、uv、Ruff、mypy strict、ESLint、Prettier、GitHub Actions |

粗略规模（本轮统计）：TypeScript/Vue 源码约 8,355 行；Python 源码约 5,201 行；Node/Vitest 测试文件 29 个（Control Server 28、Contracts 1）、Playwright 规格 1 个、Python 测试文件 16 个。代码注释密度较高，重点解释安全/生命周期约束而非复述实现。

---

## 3. 架构与主流程

### 3.1 组件职责

| 组件 | 职责 | 不做什么 |
|---|---|---|
| **Control Server** | 接收 Agent 上报；去重、解析、建任务；策略与状态机；调度桌面/浏览器动作；拥有决策循环；生成回复文本；HTTP 管理 API；独占 SQLite 写入 | 不直接驱动 Windows 输入 |
| **Python Desktop Agent** | Windows UIA、窗口激活、前台校验、键鼠、剪贴板、截图、观察树上报、急停释放；执行白名单动作 | **不含 LLM、不做决策、不维护任务状态**；不启动程序；不接受任意脚本/路径 |
| **Operator Web** | 任务/节点/统计三视图；取消、恢复、急停、筛选 | 不参与执行 |
| **LLM** | 根据观察提议下一个白名单动作 | 无执行权、无文件/网络/内存能力；不直发用户文本 |

### 3.2 消息与信任边界

- Agent ↔ Server：`ws://127.0.0.1:7070/ws/agent`，严格 WebSocket 1.0 协议，所有消息含 `schemaVersion/messageId/timestamp`；首条必须是 `agent.hello`；未知字段、错误版本、非 UTC 时间、空 UUID 一律拒绝。
- Server ↔ Agent 动作：`desktop.command`（`commandId/taskId/expiresAt/action/arguments`）；Agent 返回 `desktop.command.result`；另有 `task.cancel` 与 `system.emergency-stop`。
- 允许动作共 12 类：`WECHAT_READ_NEW_MESSAGES`、`WECHAT_SEND_TEXT`、`WINDOW_ACTIVATE`、`DESKTOP_INSPECT_TREE`、`TAKE_SCREENSHOT`、`CLIPBOARD_SET_TEXT`、`INPUT_KEY_CHORD`、`MOUSE_MOVE/CLICK/DRAG/SCROLL`、`MOUSE_CLICK_POSITION`。禁止 `RUN_SCRIPT`/`SHELL_EXEC`/`EVAL_JS` 等逃逸动作。
- 所有配置只通过环境变量；服务默认只监听 `127.0.0.1`，认证完成前拒绝非回环监听。

### 3.3 两条执行路径

1. **经典确定性快捷路径（默认）**：AI 问答三步（`ValidatePolicy → AskAi → SendChatReply`）；商品查询八步（`ParseShoppingRequest → ValidateShoppingPolicy → OpenShoppingSite → SearchProducts → ExtractCandidates → RankCandidates → SummarizeResults → SendChatReply`）。
2. **方案 B 决策循环（可选、默认关闭）**：`observe → LLM propose → 五重校验 → desktop.command 执行 → verifier 判定 → 未完成继续`。被拒提议直接丢弃，不“修补”；预算耗尽转 `WAITING_FOR_HUMAN`。

两条路径共享同一套动作白名单、策略校验与 verifier（`product-verifier` 复用 `product-ranking`），不允许为决策路径放宽校验。

### 3.4 任务状态机

`RECEIVED → PLANNED → RUNNING → SUCCEEDED`；缺参转 `WAITING_FOR_INPUT`；登录/验证码/决策预算耗尽转 `WAITING_FOR_HUMAN`；终止态为 `FAILED`、`CANCELLED`、`REJECTED`、`INTERRUPTED`。服务重启时活动任务统一置 `INTERRUPTED`（`RECOVERY_AFTER_RESTART`），不自动重放；管理员通过 `POST /api/v1/tasks/:taskId/recover` 显式以新任务重放。

---

## 4. 已实现能力明细

### 4.1 Control Server（Node）

**入口与基础设施**
- `buildApp` 组装数据库、仓储、Agent 网关、工作流、决策循环、TaskReaper、统计、产物清理。
- SQLite 四阶段 migration：Agent/命令 → 任务/步骤/确认 → 可信发送者 → 决策轨迹。`decision_traces` 以 `(task_id, round)` 唯一、任务删除级联。
- 结构化日志与脱敏（邮箱、URL 凭据、密钥赋值、长数字、敏感键）；产物按 7 天 + 500MB 预算清理，仅扫描配置目录。

**HTTP API（与 `contracts/openapi.yaml` 对齐）**
- `GET /health`
- `GET /api/v1/agents`
- `GET /api/v1/tasks?state=...`
- `GET /api/v1/tasks/{taskId}`：任务 + 步骤 + `decisionTraces`
- `POST /api/v1/tasks/{taskId}/cancel`
- `POST /api/v1/tasks/{taskId}/recover`
- `GET /api/v1/statistics?from&to&type`
- `POST /api/v1/system/emergency-stop`

**消息处理**
- `AssistantWorkflow` 先持久化去重（`source + conversationId + externalMessageId` 唯一），再走 AI 策略；AI 拒绝若不是 `COMMAND_UNSUPPORTED` 则静默或提示；`COMMAND_UNSUPPORTED` 再尝试商品解析；商品缺参转 `WAITING_FOR_INPUT` 并回复缺失字段。
- 带前缀但无法处理的指令按原因回复：`COMMAND_UNSUPPORTED`/`INVALID_ARGUMENTS` 回复支持的两种指令格式；`POLICY_DENIED` 回复“不代付款/下单”边界；`UNTRUSTED_SENDER` 与无前缀消息**静默丢弃**。
- 禁止动作正则覆盖支付/转账/下单/红包、Shell/脚本/命令行、Cookie/密码/凭据、验证码/风控绕过，中英文各一组。

**可靠性**
- 按任务类型硬超时：AI 90 秒、商品 120 秒；等待人工/补参不计时；`TaskReaper` 周期扫描兜底。
- 有限重试：仅 `ai.ask`、`product.open/search/extract` 与瞬时错误码（`ADAPTER_TIMEOUT`、`NETWORK_ERROR`、`SERVICE_UNAVAILABLE`、`TEMPORARY_UNAVAILABLE`）可重试，默认最多 2 次、指数退避；聊天发送等非幂等动作永不重试。
- 取消/急停即时广播；命令过期与重复保护；Server/Agent 双重策略。
- `GET /api/v1/statistics`：成功率（分母为成功+失败，零分母返回 `null`）、平均/P50/P95（nearest-rank）、终态错误分布（缺失归 `UNSPECIFIED`），支持 `from/to/type` 过滤。

**聊天回复桥接**
- `DesktopAgentChatReplyAdapter`：查找声明 `wechat.send` 的在线 Agent，发送 `WECHAT_SEND_TEXT` 并等待 `desktop.command.result`；无 Agent 或非 `SUCCEEDED` 均失败关闭。当前仅在 `enableDesktopChatReply` 显式启用，默认仍为 `UnavailableChatReplyAdapter`。

### 4.2 Python Desktop Agent

**协议与连接**
- 严格 pydantic 模型覆盖 Agent/Server 双向消息；`extra="forbid"`、UTC 时间、非空 UUID、64KB 消息上限；与 Node 共用 `contracts/fixtures/websocket-v1/messages.json`。
- 注册、`server.welcome` 校验、心跳、有上限指数退避重连、独立接收循环、串行命令队列；控制帧（取消/急停）不被执行中的命令阻塞。
- 默认执行器失败关闭为 `NOT_IMPLEMENTED`；急停后状态 `PAUSED`；Agent 端动作白名单、命令有效期上限 10 分钟、有界去重（1 小时/1 万条）、日志脱敏。

**Windows 基础执行器（默认关闭，需 `AGENT_WINDOWS_AUTOMATION_ENABLED=true`）**
- 纯进程名白名单（禁止路径）；窗口激活后按句柄 + 进程 ID 复核前台；剪贴板、按键组合、窗口截图；输入释放只释放确实按下的修饰键/鼠标键（避免“空抬”导致 Win11 记事本丢焦点）。
- 鼠标语义定位：`controlType/automationId/name/index` + 控件相对偏移；多命中 `UI_ELEMENT_AMBIGUOUS`、落点越界 `UI_ELEMENT_OUT_OF_VIEW`、跨进程拖拽 `POLICY_DENIED`。
- 窗口相对坐标兜底 `MOUSE_CLICK_POSITION` 默认关闭，需 `AGENT_COORDINATE_MOUSE_PROFILE=宽x高@DPI` 且实时显示档一致，否则 `POLICY_DENIED`/`DISPLAY_PROFILE_MISMATCH`/`COORDINATE_OUT_OF_WINDOW`。
- 拖拽期间按键跟踪；急停只释放确实按下的键。

**观察层 `DESKTOP_INSPECT_TREE`**
- 只读、不激活窗口、不注入输入；仍校验白名单进程。
- 节点预算默认 1000、深度默认 50、单次 UIA 调用超时默认 5 秒；超限显式 `truncated`；进程级排除 `TARGET_PROCESS_EXCLUDED`；字符串修复孤立 UTF-16 代理对、剥离私用区/控制/双向字符、截断 200 字符。
- 返回扁平 `depth` 节点数组，Control Server `rebuildTree` 还原；HMAC 脱敏在 Server 侧完成。

**微信能力**
- 发送：`windows_backend.send_chat_text` 优先按 `chat_input_field` 定位输入框，验证键盘焦点（必要时点击后备），剪贴板粘贴后读回输入框文本，确认后才按回车；失败关闭错误码 `CHAT_INPUT_NOT_FOCUSED`/`CHAT_INPUT_VERIFICATION_FAILED`。
- 接收基础层：`wechat_ingress.py` 的 HMAC 会话/发送者标识、无稳定 ID 指纹（会话 + 发送者 + 规范化文本 + 分钟时间桶 + 可见顺序）、有界去重、发布失败重试、WebSocket 主动上报。
- `wechat_source.py` 的 `WeChatUiAMessageSource` + `extract_conversation`：可见文本抽取、最多 50 条、空标题回退窗口标题；**但仍是通用启发式，未按真实控件树校准**（见 §8.3）。
- 只读取证工具 `uia_inspection.py`：最多 2000 节点，窗口标题与控件 Name 使用临时 HMAC，记录节点数/截断状态/环境信息。

**Spike 工具（固定 20 轮）**
- 记事本基础操作：`npm run test:spike:m0:notepad`
- 记事本鼠标动作：`npm run test:spike:m0:notepad-mouse`
- 微信 UIA 取证：`npm run test:spike:m0:wechat-inspect`
- 微信发送 + 读回：`npm run test:spike:m0:wechat-send`（必须 `WECHAT_SPIKE_CONFIRM=1`）

### 4.3 方案 B 决策层（M6，跨平台切片）

| 任务 | 状态 | 实现要点 |
|---|---|---|
| OBS-01 观察层 | 代码完成，真实采集未验证 | `domain/observation.ts`：`summarizeTree` HMAC 落库视图 + `renderPromptView` 受限原文 Prompt 视图；`renderUntrustedBlock` 包裹不可信内容；`truncated` 显式 |
| LLM-01 提议适配器 | 代码完成，真实模型未验证 | `OpenAiLlmDecisionAdapter`：OpenAI 兼容 `/chat/completions`，内置 `fetch`，`response_format=json_object`，temperature 0；`UnavailableLlmDecisionAdapter` 失败关闭 `DECISION_NOT_CONFIGURED`；`FakeLlmDecisionAdapter` 供测试 |
| LOOP-01 决策循环 | 代码完成，真实链路未跑通 | `AgentDecisionLoop`：每轮 observe → LLM → 五重校验 → execute → verify；取消/预算/失败路径明确 |
| 五重校验链 | 代码完成 | `validateProposal`：Schema（复用 `DesktopCommandSchema`）→ 动作白名单（排除 `WECHAT_*` 与脚本类）→ 参数范围 → 禁止行为文本扫描 → 目标进程白名单；任一步失败统一 `PROPOSAL_REJECTED` |
| VERIFY-01 确定性 verifier | 代码完成 | `verifyProductCandidates` 复用 `validateProductCandidates` + `rankProducts`；空候选/超预算/字段非法判“尚未完成”而非报错 |
| BUDGET-01 三重预算 | 代码完成，数值未冻结 | 默认 `maxRounds=12`、`maxTokens=8000`、`maxWallClockMs=110000`；超限 `DECISION_BUDGET_EXHAUSTED` → `WAITING_FOR_HUMAN` |
| TRACE-01 轨迹与回放 | 代码完成，真实轨迹未采集 | `decision_traces` 表 + 仓储；`GET /api/v1/tasks/{taskId}` 返回 `decisionTraces`；`ReplayLlmDecisionAdapter` 只替换 LLM 调用，提议仍走同一校验链，缺轮报错不跳过 |
| 驱动层 | 代码完成，未接真实 Agent | `AgentObservationAdapter` 下发 `DESKTOP_INSPECT_TREE`；`AgentCommandExecutor` 复用 `desktop.command` 幂等/超时/策略；失败映射 `AGENT_UNAVAILABLE`/`ADAPTER_TIMEOUT`/`POLICY_DENIED` 等 |
| 循环装配 | 代码完成，默认关闭 | `resolveDecisionLoopWiring` 需 `DECISION_LOOP_ENABLED=true` + Agent ID + 目标进程在白名单 + LLM 已配置 + ≥16 字符 HMAC 密钥；缺任一回落经典路径并记录 `reason` |
| 商品主路径接缝 | 代码完成，默认不注入 | `ProductSearchWorkflow` 可选 `decisionStrategy` + `decisionDrivers`；drivers 按任务工厂创建，避免任务 B 验证任务 A 的屏幕 |
| 商品行抽取器 | 启发式，未真实校准 | `product-row-extractor.ts` 基于价格正则 + 最长非价格标签；无链接时用首个允许域名兜底（`source: "uia-tree"`） |

**安全性质**：LLM 只输出结构化提议；提议是数据不是命令；一切执行仍走 `desktop.command`；成功由 verifier 判定；观察的 Prompt 视图保留可读标签（否则模型无法决策），持久化视图为 HMAC token（落库不泄露）。

### 4.4 Operator Web

- 三视图：任务监控、执行节点、统计看板；每 3 秒刷新。
- 任务列表按 8 种状态筛选；详情含步骤时间线、结果、错误码、原始商品链接。
- `FAILED`/`INTERRUPTED` 可“重新执行”（基于原请求创建新任务，保留原记录）；非终态可取消。
- 紧急停止两次点击确认（4 秒窗口），对全部节点生效。
- 统计看板：总体/AI 问答/商品查询三卡片（成功率、总任务、闭环完成、成功/失败、平均耗时、P50/P95）+ 错误分布条形图 + 固定“测试夹具不代表真实成功率”声明。
- 离线夹具 `public/offline-demo.html`：零依赖单文件、可 `file://` 打开、六场景、红白警示条与水印，明确标注“测试夹具”。
- **未实现**：任务详情展示 `decisionTraces`（API 已返回，前端类型与视图尚未消费）。

### 4.5 契约与工程化

- `packages/contracts`：TypeBox Schema + 静态类型，覆盖 Agent 注册/心跳、聊天消息、桌面命令 12 类、命令结果、取消、急停、协议错误；`additionalProperties: false` 贯穿。
- `contracts/openapi.yaml`：HTTP API 机器可读契约，端点与实现一致。
- `contracts/fixtures/websocket-v1/messages.json`：Node/Python 共用契约夹具。
- 根 `package.json` 提供 `check`（Node + Python + M1 集成）、`check:all`（等价）、分项 `check:node`/`check:python`、Spike 与稳定性命令。
- CI（`.github/workflows/ci.yml`）三 job：Node（ubuntu，含 Playwright UI 测试）、Python（windows-latest，Ruff/mypy/pytest）、Agent 集成（windows-latest，真实 Node/Python 进程注册/重连/急停）。

---

## 5. 实机证据与验证状态

### 5.1 已取得的真实 Windows 证据

| 项目 | 结果 | 时间/环境 | 来源 |
|---|---|---|---|
| 记事本基础操作 Spike A | **20/20（100%）** | 2026-10-04，Windows 11 build 26200、1920×1080、缩放 100% | `docs/08`；报告 `data/artifacts/m0/reports/notepad-spike-20261004-043759360660.json` |
| 急停“空抬”焦点缺陷修复后复验 | **20/20（100%）** | 2026-10-09，同一目标机 | `docs/08`；`changelog/2026-10-10-fix-unmatched-key-release.md` |
| 记事本鼠标动作 Spike A2 | **19/20（95%）** | 2026-10-04，同一目标机；唯一失败为前台复核 fail-closed，未注入输入 | `docs/08`；报告 `.../notepad-mouse-spike-20261004-085330813192.json` |
| 微信发送 + 已发送消息读回 | **20/20（100%）** | 2026-11-17，微信 4.x `Weixin.exe`、Windows 11 build 26200、2560×1600、DPI 144、Python 3.11.18、pywinauto 0.6.9；文件传输助手 | `changelog/2026-11-17-m0-wechat-spike-passed.md`；报告 `C:\automation-data\artifacts\reports\wechat-spike-20261117-132448514655.json` |

补充：微信发送 Spike 的 20 轮逐轮 369–410ms（均值 386.8ms）、`error_counts={}`、每轮 `observed_matches=1`；发送前校验会话标题、焦点与粘贴读回，任何不确定都失败关闭。**操作者目视核对 20 条消息条数尚未补记**。

### 5.2 明确未验证/未执行

- 微信**接收**侧：未用第二账号或手机端验证“读取 → 去重 → 回复”；`extract_conversation` 未按真实控件树校准。
- AI 页面 Playwright 问答（Spike C）：未执行。
- 购物站点搜索与字段抽取（Spike C）：未执行；字段准确率 ≥95%、20 查询 ≥90% 未测。
- Windows 全链路 E2E、完整闭环备份视频：未执行。
- 两秒急停真实释放耗时：未实测。
- M1 两小时稳定性：`npm run test:stability:m1` 未执行（代码/脚本存在）。
- 八小时稳定性：未执行。
- 目标软件版本、演示账号、分辨率/DPI、网络条件四要素的实验数据：未固化。
- 决策循环真实桌面采集、真实模型质量、真实站点成功率：未验证。
- 鼠标 Spike 第二次独立 20 轮重复：未执行（当前仅一次 19/20）。

### 5.3 自动化测试记录

- 最近一次有记录的全门结果（`changelog/2026-11-27-merge-wechat-branch.md`）：`npm run check` PASSED，Node 373 + 10 项、Python **289 通过 / 2 跳过**、覆盖率 **93.39%**、`mypy src tests` 0 错误。
- `docs/08-development-status.md:142` 同日仍写 Python **244 通过 / 2 跳过**、覆盖率 **92.60%**；两处数字不一致（见 §8.7）。
- 历史 CI：Python job 与集成 job 已在 GitHub Actions `windows-latest` 上通过（`docs/08` 记录 CI run `36691157463`、`36695036267`）。

### 5.3.1 2026-11-28 环境安装后复跑（本轮新增）

| 检查 | 结果 |
|---|---|
| `npm run check:node` | **PASSED**：28 个测试文件、373 项测试通过；覆盖率 92.37%；TypeScript 构建成功 |
| `npm run check:python` | **PASSED**：289 passed / 2 skipped；覆盖率 93.39%；`mypy src tests` 0 错误 |
| `npm run test:integration:m1:python` | **PASSED**：注册、服务重启重连、急停 `PAUSED` 状态均通过 |
| `npm run test:ui:m3` | **PASSED**：12 项桌面/移动视口 Playwright 测试全部通过 |

本轮安装的实际环境：

| 组件 | 版本/位置 |
|---|---|
| Node.js / npm | v24.18.0 / 11.16.0 |
| Python | 3.11.17（由 `uv python install 3.11` 安装，项目 `.venv` 使用） |
| uv | 0.12.24 |
| Playwright | 1.63.0；Chromium 1243 已安装到默认目录 `%LOCALAPPDATA%\ms-playwright`（通过 npmmirror 镜像下载） |
| Git | 2.56.0.windows.2 |

环境安装注意事项：

- **`uv.lock` 本地被自动改写**：本机 uv 0.12.24 运行 `uv sync/run` 时会把仓库锁文件从 `revision = 3` 升到 `5`，并把 registry URL 换成本机配置的清华镜像。本轮已验证后用备份恢复仓库原文件；**日常本地运行 `npm run check` 后请检查 `git diff apps/desktop-agent-python/uv.lock`，不要把这类环境性变更提交**。CI 使用 uv 0.12.18，与仓库锁文件兼容。尝试用 `uv self update 0.12.18` 降级被拒绝（本机 uv 不是独立安装脚本文档安装的，`self update` 不可用），故保留 0.12.24。
- **npm allow-scripts**：npm 11.16 跳过了 `better-sqlite3`（node-gyp rebuild）与 `esbuild`（postinstall）的安装脚本；两者均用包内预编译二进制验证可用（`better-sqlite3` 内存库读写、`esbuild` TS 转换均通过）。若将来需要从源码重建原生模块，才需要管理员安装 MSVC Build Tools；当前未安装。
- **npm 缓存**：原配置 `<原 npm 缓存目录>` 对当前用户不可写，`npm install` 会报 `EPERM`；已把用户级 cache 改为 `%LOCALAPPDATA%\npm-cache`，后续 `npm install` 不需要再传 `--cache`。
- **Playwright 下载**：官方 CDN 在本机卡在 0%；按 `docs/07` 使用 `PLAYWRIGHT_DOWNLOAD_HOST=https://registry.npmmirror.com/-/binary/playwright` 成功。首次后台任务残留进程占用 `__dirlock`，已终止残留进程后安装到默认目录。
- **PowerShell 7**：文档推荐但非 `npm run check` 必需；本轮 winget 安装长时间停在“正在启动程序包安装”，已终止，未完成。Git Bash 可执行全部命令，不影响仓库构建与测试；网络恢复后可用 `winget install Microsoft.PowerShell` 重试。

### 5.4 里程碑状态

| 里程碑 | 状态 | 说明 |
|---|---|---|
| M0 技术 Spike | **部分完成，未整体通过** | 记事本 20/20、鼠标 19/20、微信发送 20/20；微信接收、AI 页面、购物站点未通过；M0 退出标准“微信收发必须通过”未满足 |
| M1 工程骨架 | **代码完成，验收未完成** | 注册/心跳/重连/急停集成测试通过；两小时稳定性未执行；真实 Windows 服务重启恢复未验证 |
| M2 AI 问答闭环 | **跨平台代码与 Fake 模拟完成，真实集成未验证** | 策略/去重/工作流/管理台可用；真实 AI 页面 Adapter 未实现；微信接收未验证 |
| M3 商品查询闭环 | **跨平台代码与 Fake 模拟完成，真实集成未验证** | 解析/校验/排序/回复/预算硬过滤可用；真实站点 Adapter 未实现 |
| M4 可靠性与安全 | **跨平台代码与模拟验证完成，真实环境项未验证** | 超时/重试/恢复/脱敏/清理/双重策略可用；真实页面诊断、两秒急停实测、八小时稳定性未做 |
| M5 答辩准备 | **跨平台可开发部分完成，真实环境项未验证** | 三视图、统计、离线夹具、交付文档齐全；E2E、视频、版本/账号固化、真实实验数据未完成 |
| M6 方案 B 决策层 | **跨平台切片完成，真实环境侧未验证** | 观察/LLM 适配器/五重校验/循环/verifier/预算/轨迹回放/装配门控齐备，默认关闭；真实桌面观察、真实模型、站点成功率、管理台轨迹未完成 |

---

## 6. 当前可运行能力矩阵

| 能力 | 直接启动服务 | 自动化测试/夹具 | 真实 Windows/站点 |
|---|---|---|---|
| Control Server + SQLite + WebSocket | ✅ 可运行 | ✅ 单测/集成 | ✅ 进程级集成（注册/心跳/重连/急停） |
| Python Agent 协议/调度/策略 | ✅ 可运行（占位执行器） | ✅ 单测/契约 | ✅ 进程级集成 |
| 记事本窗口激活/键鼠/剪贴板/截图 | ⚠️ 需显式启用 Windows 执行器 | ✅ 假后端单测 | ✅ 20/20、鼠标 19/20 |
| 微信发送 + 读回 | ⚠️ 需启用 + 白名单 + 已打开会话 | ✅ 假控件树单测 | ✅ 20/20（校准过的 4.x 环境） |
| 微信接收 | ❌ 未校准 | ✅ 假控件树/HMAC/去重单测 | ❌ 未验证 |
| AI 页面问答 | ❌ 无真实 Adapter（`ADAPTER_NOT_CONFIGURED`） | ✅ Fake 20 次闭环 | ❌ 未验证 |
| 商品查询 | ❌ 无真实 Adapter（`ADAPTER_NOT_CONFIGURED`） | ✅ Fake 20 次闭环 | ❌ 未验证 |
| 决策循环 | ⚠️ 默认关闭；完整配置才启用 | ✅ Fake LLM/注入驱动 | ❌ 真实 Agent/模型未跑通 |
| 管理台三视图/急停/恢复/统计 | ✅ 可运行 | ✅ Playwright 桌面+移动视口 | ✅ 本机可用（数据为 Fake/夹具） |
| 全链路“聊天→AI→购物→回复” | ❌ | ⚠️ 模拟链路可跑 | ❌ 未验证 |

注意：直接启动的服务**不会注入 Fake**；未配置真实 Adapter 时返回 `ADAPTER_NOT_CONFIGURED`，桌面占位执行器返回 `NOT_IMPLEMENTED`。Fake 闭环只存在于自动化测试中。

---

## 7. 当前限制与已知行为

1. **不具备验收条件**（`docs/08` 明确结论）。
2. **真实业务应用未接入**：AI 页面、购物站点均无真实 Adapter；微信接收未校准；Windows 全链路未执行。
3. **决策层真实侧未验证**：虽然代码切片完成，但真实 `DESKTOP_INSPECT_TREE` 采集、真实 LLM 质量、站点成功率、管理台轨迹展示均未完成；决策循环默认关闭。
4. **预算数值是占位值**：`maxRounds=12`、`maxTokens=8000`、`maxWallClockMs=110000` 需真实成本/时延实测后冻结。
5. **观察层节点预算 400 是推断值**：商品列表页建议值未在真实页面测量；超时行为仅用假 wrapper 验证，真实卡死未复现。
6. **商品行抽取器是启发式**：基于价格正则，从未在真实店铺页面运行；无链接时用首个允许域名兜底。
7. **视觉兜底未实现**：截图 + 多模态模型路径只有设计，模型型号未冻结。
8. **意图解析补足（D10）未实现**：当前仍是纯正则；自然语言/中文数字预算（如“三百块以内”）会判 `COMMAND_UNSUPPORTED`。
9. **策略拒绝不产生任务记录**：`REJECTED` 状态已定义，但无代码路径创建；管理台看不到被拒记录，只在聊天中回复提示。
10. **服务只监听回环、无认证**：公网/局域网部署需先做认证与来源限制；当前非回环配置直接拒绝启动。
11. **C# Agent 已移除**（ADR-009）：不再有 .NET 回退基线；WSL/macOS 无法运行 pywinauto 真实桌面。
12. **微信通道决策存在张力**：ADR-011（微信 4.1.15.13 只暴露 Qt 空壳、不作为演示通道）与 2026-11-17 微信 4.x 发送证据冲突；`docs/08` 已标注 ADR-011 待复核，但 ADR 本身未修订。
13. **文档时效性问题**：`docs/12` 与 `README` 仍有“决策层尚未实现”的过期表述（见 §8.7）。

---

## 8. 关键缺口与风险（按影响排序）

> 以下除特别标注外，均为**静态阅读代码/文档**得出的结论；未在本轮实机验证。

### 8.1 【高】Agent 策略白名单未包含 `DESKTOP_INSPECT_TREE`，决策循环观察会在 Agent 端被拒

> 后续修复（2026-11-29）：该动作已加入 `ALL_DESKTOP_ACTIONS` 并补策略单测；
> 本节保留为修复前的分析记录。

- 代码事实：`apps/desktop-agent-python/src/desktop_agent/policy.py:10-24` 的 `ALL_DESKTOP_ACTIONS` 只列出 11 个动作，**没有 `DESKTOP_INSPECT_TREE`**；`CommandDispatcher.execute`（`execution.py:127-132`）对每个命令先做 `AgentCommandPolicy.evaluate`，动作不在白名单即返回 `POLICY_DENIED`。
- 后果：即使 Server 侧决策循环已装配、`AgentObservationAdapter` 已下发 `DESKTOP_INSPECT_TREE`，默认配置的 Python Agent 也会在执行器之前拒绝该命令。
- 加重项：`AgentCommandPolicy.parse_allowed_actions`（`policy.py:58-69`）会把 `DESKTOP_INSPECT_TREE` 判为“未知动作”并拒绝启动，因此**无法通过 `AGENT_ALLOWED_ACTIONS` 临时添加**。
- 这与 `protocol.py:313-315` 已定义该命令、`windows_executor.py:315-376` 已实现 `_execute_inspect_tree` 的事实不一致，属于真实链路未跑通的直接原因之一。
- 建议：把 `DESKTOP_INSPECT_TREE` 加入 `ALL_DESKTOP_ACTIONS`，补策略/分发表驱动测试，并在 `docs/08` 记录修复前决策循环真实观察不可用。

### 8.2 【高】`WECHAT_SEND_TEXT` 忽略 `conversationId`，回复可能发到当前打开的任意会话

- 代码事实：`apps/desktop-agent-python/src/desktop_agent/windows_executor.py:245-257` 的 `WECHAT_SEND_TEXT` 分支只调用 `find_window(wechat_process_name, None)`，随后 `send_chat_text(target, text)`；`arguments.conversationId` 从未参与定位或校验。
- 后果：Node 侧 `DesktopAgentChatReplyAdapter` 带上的 HMAC `conversationId` 无法保证回复回到原会话；实际行为是“发给当前打开的会话”。在单会话演示中通常可行，但不满足“回复原会话”的闭环语义，也存在发错会话的风险。
- 历史记录已识别该问题（`changelog/2026-10-11-scope-direction-briefing.md`），但当前代码仍未解决。
- 建议：在发送前校验当前会话标题/标识与目标一致（可复用 Spike 的 `current_chat_name_label` 校准结果），不一致则 `TARGET_WINDOW_MISMATCH` 或专用错误码失败关闭；`conversationId` 若为 HMAC，需在 Agent 侧维护“HMAC → 当前会话”映射，或由 Server 下发可校验的会话标识。该能力需单独 ADR/契约变更，不能靠放宽校验解决。

### 8.3 【高】微信接收侧仍未校准

- `wechat_source.py:32`：`CHAT_TITLE_AUTOMATION_IDS` 仍是**空集合**，尽管 2026-11-17 取证已识别 `current_chat_name_label`；`extract_conversation` 因此总是回退到窗口标题。
- `extract_conversation`（`wechat_source.py:52-89`）把所有可见 `ListItem`/`Text` 节点都当作消息，`sender_label` 直接等于 `conversation_label`；真实控件树中可能混入 UI 标签、时间戳、按钮文本，导致“读取 → 去重 → 回复”误判。
- `WeChatUiAMessageSource.poll` 只读取当前活动会话，没有会话切换/选择能力；MVP 单联系人场景可接受，但需明确限制。
- 现有证据只证明**发送 + 已发送消息读回**，不能证明接收侧可用；`docs/08` 已把 M0 拆成两条，未整体宣布微信收发通过。

### 8.4 【高】AI 页面与购物站点没有真实 Adapter

- `docs/02` §3.3 明确 Browser Worker“尚未实现”；`apps/control-server` 无 Playwright 代码。
- `UnavailableAiQuestionAdapter` / `UnavailableProductSearchAdapter` 默认返回 `ADAPTER_NOT_CONFIGURED`；Fake 仅在测试中注入。
- 因此“接收指令 → 咨询 AI → 完成购物查询 → 返回最优结果”的真实闭环尚不成立；当前只完成控制面、协议面、安全面与模拟面。
- 需要的下一步：冻结 AI 站点/账号、购物站点/账号，完成 Playwright Adapter 与 20 轮验证；遇到登录/验证码转 `WAITING_FOR_HUMAN`，不绕过。

### 8.5 【中高】决策循环真实链路未跑通，且商品抽取器未校准

- 装配门控严格（六项依赖齐全才启用），这是正确的安全默认；但也意味着当前没有真实环境证据。
- `product-row-extractor.ts` 基于价格正则与最长标签，未在真实店铺页面运行；无链接时用首个允许域名兜底，可能产生“可验证但非真实链接”的结果。`docs/08` 已将其列为未完成项。
- 观察层真实节点规模/截断率/超时行为未在真实列表页测量；`maxNodes=400` 是推断值。
- 管理台不展示 `decisionTraces`（API 已返回），无法回答“AI 为什么点这里”；UI-01 未完成。
- 真实 LLM 质量、成本、轮数 P50/P95 未测；预算数值未冻结。

### 8.6 【中】文档与代码/文档之间存在过期或矛盾表述

| 位置 | 问题 | 正确现状 |
|---|---|---|
| `README.md:194-196` | “决策层目前尚未实现（无 LLM 客户端、无决策循环）” | 决策层跨平台切片已实现（README 自身 §21-24 与 `docs/08` 均已说明） |
| `docs/12-demo-script.md:116`、`:122` | “决策层尚未实现（`docs/08`）”“无 LLM 客户端、无决策循环、无 verifier、无轨迹回放” | verifier、轨迹、循环、LLM 适配器均已存在；应改为“跨平台切片完成、真实链路未验证、默认关闭” |
| `docs/10-user-manual.md:32-33` | “`问AI` 后的冒号可省略” | `ai-question-command.ts:51` 正则 `^(?:问\s*AI|问AI)\s*[：:]\s*(.+)$` **要求冒号**；无冒号会被判 `COMMAND_UNSUPPORTED` |
| `docs/08-development-status.md:142` | Python “244 通过 / 2 跳过、覆盖率 92.60%” | `changelog/2026-11-27-merge-wechat-branch.md:65` 记录同次全门为 “Python 289 通过 / 2 跳过、覆盖率 93.39%”；两处需统一 |
| `README.md:194` 与 `docs/08` M6 节 | 前者说未实现，后者说已落地切片 | 应统一为“切片完成、真实环境未验证、默认关闭” |

这些不一致不影响运行，但会误导答辩口径与后续接手者，建议作为独立文档任务修正（按守卫规则需写 changelog）。

### 8.7 【中】其他工程/产品约束

- **无认证、仅回环**：`config.ts:21-27` 强制回环；公网/局域网部署必须先做认证与来源限制，不能直接放开。
- **`REJECTED` 任务不落库**：策略拒绝只在聊天中回复，管理台无记录；`docs/10` 已如实说明。若要审计拒绝记录，需新增任务类型/迁移，属独立任务。
- **微信进程默认值与版本**：默认 `Weixin.exe`（微信 4.x）；3.x 需显式 `WeChat.exe`。ADR-011 仍写着 4.1.15.13 不可用，与新证据冲突；是否把微信 4.x 定为演示通道需产品/导师决策。
- **坐标兜底默认关闭**：`MOUSE_CLICK_POSITION` 必须显式校准显示档；当前微信证据为 2560×1600、DPI 144，与 `docs/07` 推荐的 1920×1080、100% 不同，坐标路径不可据此宣称已验证。
- **单个 Spike 样本**：鼠标仅一次 19/20，微信发送仅一次 20/20；均缺第二次独立重复。
- **Python 能力枚举与 Node 契约不完全一致**：Python `AgentCapability` 有 `OBSERVE`（`protocol.py:71`），Node `AgentCapabilitySchema`（`packages/contracts/src/index.ts:14-21`）没有 `observe`；当前 Python 配置也从未声明 `observe`，因此未触发协议失败，但属于契约漂移风险。
- **决策循环 `isTaskComplete` 语义**：只有 `proposal.taskComplete === true && verifier passed` 才成功；若 verifier 已满足但模型未声明完成，循环会继续到预算耗尽。这是“模型自述不算成功”的保守实现，但可能导致不必要轮次，需在真实模型上调优。

---

## 9. 建议的下一步（按优先级）

### P0：打通真实闭环的最小路径

1. **修复 Agent 观察动作策略缺口**：将 `DESKTOP_INSPECT_TREE` 加入 `ALL_DESKTOP_ACTIONS`，补 `AgentCommandPolicy`/`CommandDispatcher` 测试；确认 Server 下发的观察命令能到达 `_execute_inspect_tree`。这是决策循环真实化的前置。
2. **微信接收校准 + 20 轮“接收 → 去重 → 回复”**：用手机或第二账号发送唯一消息；按 `current_chat_name_label`/`chat_message_list` 校准 `extract_conversation`；验证 HMAC 指纹去重与回复到原会话。若 `conversationId` 无法映射，先按“单会话演示”明确限制，不要假装已支持多会话。
3. **AI 页面 Playwright 20 轮**：冻结目标 AI 站点与测试账号，完成问答 Adapter，记录成功率、耗时与失败分类；登录/验证码转人工。
4. **真实闭环 20 轮**：微信指令 → AI 页面 → 回复（先 AI 问答，再商品查询）；这是中期/答辩最有说服力的证据。
5. **文档一致性修正**：统一 `README`/`docs/10`/`docs/12`/`docs/08` 的决策层与测试数字表述；按守卫规则写 changelog。

### P1：增强真实性与可演示性

6. **M1 两小时稳定性**：`npm run test:stability:m1`，可夜间执行；补真实 Windows 服务重启恢复。
7. **购物站点 20 次查询**：冻结站点/账号/允许域名，完成 Playwright 搜索与字段抽取；验证预算硬过滤与字段准确率。
8. **决策循环真实观察**：在真实商品列表页执行一次 `DESKTOP_INSPECT_TREE`，记录节点数/耗时/截断率，冻结 `maxNodes`；校准 `product-row-extractor`。
9. **两秒急停实测**：在真实 Windows 执行器上测量从触发到无新输入的时间；补 8 小时稳定性。
10. **管理台决策轨迹视图**：展示每轮观察摘要、提议、校验结论、动作与 token 消耗；区分经典路径与决策循环。

### P2：交付收尾

11. **冻结预算数值**：真实成本/时延实测后写入 `docs/03` 与 `docs/06` §3.2。
12. **视觉兜底**：确定多模态模型型号与截图路径；仅在结构树不足时启用。
13. **D10 意图解析补足**：正则失败后追加一次 LLM 解析，结果走同一校验链；覆盖中文数字预算。
14. **全链路 E2E 与备份视频**：Windows 实机、四要素实验数据（版本/日期/网络/样本量）、演示账号固化。
15. **ADR-011 复核**：根据微信 4.x 发送证据决定是否修订通道决策；若修订，同步 `docs/01/02/06/08`。

---

## 10. 验收判断

| 判断项 | 结论 |
|---|---|
| 中期报告能否交付 | **能**，但必须按“进行中”口径：架构/安全/模拟闭环/基础实机证据充分；真实闭环未完成 |
| 是否满足 M0 退出标准 | **否**：微信收发必须通过，接收侧未验证；AI/购物 Spike 未执行 |
| 是否满足 M1 退出标准 | **否**：两小时稳定性未执行；真实 Windows 服务重启恢复未验证 |
| 是否满足最终验收指标 | **否**：AI 闭环、商品查询、字段准确率、全链路 E2E、两秒急停、8 小时稳定性均无真实数据 |
| 是否可对外声称“AI 自主操作购物网站” | **否**：决策循环代码存在但默认关闭，真实桌面/模型链路未跑通；答辩只能演示模拟或如实说明 |
| 是否可安全演示 | **可以**：记事本/鼠标/微信发送实机 + Fake 闭环 + 离线夹具；不得把夹具数据表述为真实站点成功率 |

**总体判断：项目处于“工程骨架与安全设计成熟、真实业务闭环尚未打通”的阶段。** 下一阶段的重点不是继续增加跨平台功能，而是把微信接收、AI 页面、购物站点三条真实链路打通并留下可复核的实机证据。

---

## 附录 A：关键文件索引

| 主题 | 文件 |
|---|---|
| 产品目标 | `.trae/skills/product-target/SKILL.md` |
| 开发守卫/changelog 规范 | `.trae/skills/human-operation-simulator-guardrails/SKILL.md`、`changelog/README.md` |
| 需求/范围/红线 | `docs/01-requirements-and-scope.md` |
| 架构/职责/状态机 | `docs/02-system-architecture.md` |
| 契约/实体/错误码/配置 | `docs/03-contracts-and-data.md`、`contracts/openapi.yaml`、`packages/contracts/src/index.ts` |
| 实施计划/里程碑 | `docs/04-implementation-plan.md` |
| 测试与验收 | `docs/05-testing-and-acceptance.md` |
| 决策与风险（ADR） | `docs/06-decisions-and-risks.md` |
| Windows 环境/Spike 步骤 | `docs/07-windows-test-environment.md` |
| 当前开发状态 | `docs/08-development-status.md` |
| 安装/用户/设计/演示 | `docs/09`–`docs/12` |
| 方案 B 设计 | `docs/14-plan-b-design.md`、`docs/13-architecture-fit-analysis.md` |
| Control Server 入口 | `apps/control-server/src/app.ts`、`server.ts` |
| 决策循环 | `apps/control-server/src/application/agent-decision-loop.ts`、`decision-loop-wiring.ts` |
| 五重校验 | `apps/control-server/src/domain/decision-action.ts` |
| 观察层（Server） | `apps/control-server/src/domain/observation.ts` |
| Python Agent 入口 | `apps/desktop-agent-python/src/desktop_agent/main.py`、`client.py` |
| Windows 执行器 | `apps/desktop-agent-python/src/desktop_agent/windows_executor.py`、`windows_backend.py` |
| 微信收发 | `apps/desktop-agent-python/src/desktop_agent/wechat_source.py`、`wechat_ingress.py`、`wechat_spike.py` |
| 观察采集（Agent） | `apps/desktop-agent-python/src/desktop_agent/observation.py`、`observation_text.py` |
| 管理台 | `apps/operator-web/src/App.vue`、`stores/operations.ts`、`api.ts` |
| 最近合并记录 | `changelog/2026-11-27-merge-wechat-branch.md` |
| 微信发送证据 | `changelog/2026-11-17-m0-wechat-spike-passed.md` |
| 中期评估 | `changelog/2026-11-17-midterm-progress-assessment.md` |

## 附录 B：常用命令

```bash
# 安装
npm install
uv sync --project apps/desktop-agent-python

# 日常质量门（Node + Python + M1 集成）
npm run check

# 仅 Node / 仅 Python
npm run check:node
npm run check:python

# 两小时稳定性（需真实 Node/Python 进程）
npm run test:stability:m1

# Windows M0 Spike（必须未锁定的交互式桌面）
npm run test:spike:m0:notepad
npm run test:spike:m0:notepad-mouse

# 微信只读取证 / 发送读回（必须专用测试会话并显式确认）
npm run test:spike:m0:wechat-inspect
WECHAT_EXPECTED_CONVERSATION="专用测试会话名" \
WECHAT_SPIKE_TITLE_AUTOMATION_ID="取证得到的 AutomationId" \
WECHAT_SPIKE_CONFIRM=1 \
npm run test:spike:m0:wechat-send

# 管理台 UI 测试
npm run test:ui:m3

# 启动
TRUSTED_SENDER_IDS=hashed-sender-id npm run dev
npm run dev:web
uv run --directory apps/desktop-agent-python desktop-agent-python
```

---

*本报告基于 2026-11-28 的工作区快照；未修改任何产品代码、契约或既有文档，仅新增 `docs/records/2026-11-28-reportNow.md`。*
