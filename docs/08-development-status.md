# 开发状态

最后更新：2026-12-05

本文记录仓库当前已实现和未实现的事实状态。实施顺序与验收标准仍以
[`04-implementation-plan.md`](04-implementation-plan.md) 和
[`05-testing-and-acceptance.md`](05-testing-and-acceptance.md) 为准。

## 状态说明

- **已完成**：代码和要求范围内的自动化验证均已完成。
- **部分完成**：只有明确列出的子项完成，里程碑退出标准尚未满足。
- **未开发**：仓库中没有对应实现。
- **未验证**：可能已有设计或局部代码，但没有要求环境下的验证证据。

## 方案 B 转向说明（2026-10-10）

项目已决定由"方案 A 确定性工作流"转向"方案 B：LLM 自主决策的操作代理"
（ADR-010，设计见 [`14-plan-b-design.md`](14-plan-b-design.md)）。截至本文更新时：

- **决策层已有跨平台基础切片（2026-10-23）**：新增 `OpenAiLlmDecisionAdapter`（内置 `fetch`、
  OpenAI 兼容、默认失败关闭 `DECISION_NOT_CONFIGURED`）、五重校验链、决策循环 `AgentDecisionLoop`、
  三重预算与决策轨迹实体；均以 Fake LLM 与注入式桩通过模拟断言（见 `changelog/2026-10-23-m6-decision-foundation.md`）。
  仍**无任何真实 LLM 客户端依赖**（`openai`/`anthropic`/`langchain`/`ai-sdk` 等均为 0 命中，D9），
  真实模型质量与站点成功率未验证。此前 AI 在系统中的角色仍是"被打开提问的网页"。
- **观察层已打通到 Agent 执行侧（2026-10-24，跨平台模拟验证）**：`DESKTOP_INSPECT_TREE`
  现在有真实的 Python 执行器（`observation.py` + `observation_text.py`），含节点预算、
  深度上限、**单次 UIA 调用超时**、进程级排除、代理对/私用区/控制字符清洗，结果经
  `desktop.command.result.observation` 回传；域侧 `summarizeTree` 负责 HMAC 脱敏。
  契约与共享 fixture 双端校验。**但真实 Windows 采集未执行**（未打开真实浏览器列表页），
  见 `changelog/2026-10-24-windows-mcp-observation-lessons.md`。
- **脱敏边界已修正 + 真实驱动层就位（2026-11-02，跨平台模拟验证）**：此前实现把 HMAC
  脱敏用在**进模型之前**，模型收到的树只有 token、无法据标签判断界面，功能不可用。现已
  拆成两个视图（一次采集 `ObservationCapture` 同时产出）：Prompt 视图保留截断后的
  `name` 并包进 `<untrusted-ui-observation>` 分隔符；持久化视图仍为 HMAC token。同时新增
  `AgentObservationAdapter`（`DESKTOP_INSPECT_TREE` 经 AgentGateway 下发并还原为 capture）
  与 `AgentCommandExecutor`（复用 `desktop.command` 幂等/超时/策略）。**驱动尚未在
  `app.ts` 点亮**——确定性 verifier 未实现，接上会得到"能看见但判不了成功"的半成品。
  见 `changelog/2026-11-02-observation-prompt-boundary-and-drivers.md`。
- **确定性 verifier 与循环装配已落地（2026-11-02，跨平台模拟验证）**：
  `domain/product-verifier.ts` 复用 `validateProductCandidates` + `rankProducts` 判定
  "当前页面是否已能产出排名结果"，与经典路径共用同一套校验，不会各判各的；
  `application/decision-loop-wiring.ts` 把观察适配器、执行适配器、verifier 组装成
  按任务独立的 drivers，由 6 个环境变量门控，**默认关闭**，
  缺任一即回落经典路径并记录原因。见 `changelog/2026-11-02-verifier-and-loop-wiring.md`。
- **决策轨迹已持久化并可回放（2026-11-02，跨平台模拟验证）**：新增 `decision_traces`
  表（`(task_id, round)` 唯一、任务删除级联）与仓储；`GET /api/v1/tasks/{taskId}` 返回
  `TaskDetail.decisionTraces`。回放适配器**只替换 LLM 调用**，提议仍走同一条五重校验链，
  原先被拒的提议以相同 `rejectionCode` 再次被拒；残缺轨迹不会被当作完整运行。
  见 `changelog/2026-11-02-decision-trace-persistence-and-replay.md`。
- **安全边界未变**：ADR-010 明确 LLM 只提议、不执行，成功由确定性 verifier 判定，
  禁止动作清单与双重策略校验继续生效。
- **聊天入口通道不在本期范围**（ADR-011）：微信 4.1.15.13 只暴露 Qt 无障碍空壳的结论仍成立，
  但 2026-11-17 已证实微信 4.x 的发送侧可用，通道口径需按新证据复核；本期先用
  本地/模拟入口驱动闭环。
- M6 实施项与退出标准见 [`04-implementation-plan.md`](04-implementation-plan.md)。

## 微信接收校准与发送会话校验（2026-11-29，代码完成；实机 BLOCKED）

- **接收解析已按已知控件 ID 收紧**：`wechat_source.py` 使用
  `current_chat_name_label` / `chat_message_list`，只把消息列表子树中的 `ListItem`
  当消息，去掉了“所有可见 Text 都是消息”的旧启发式；支持可配置的自身消息前缀过滤。
  真实消息条目结构仍未在可用控件树上校准，因此**不声称接收链路已验证**。
  **自身/对方消息的结构化识别尚未校准**：生产 ingest 在可用控件树上校准前不得启用，
  否则 Agent 自己的回复可能被重新当作用户指令读取。
- **指纹去掉了轮询时刻分钟桶**：`wechat_ingress.py` 的可见消息指纹改为
  会话 + 发送者 + 规范化文本 + 可见顺序；此前 `observed_at` 是轮询时刻，跨分钟会给
  同一消息生成新指纹。稳定 `source_message_id` 仍优先。
- **发送前会话校验**：`windows_backend.read_conversation_title` 读取
  `current_chat_name_label`；`WECHAT_SEND_TEXT` 用 `AGENT_IDENTITY_KEY` 计算标题
  HMAC 并与 `conversationId` 比较，不一致返回 `CONVERSATION_MISMATCH`，标题缺失返回
  `CONVERSATION_TITLE_NOT_FOUND`，缺少 key 返回 `CONVERSATION_VERIFICATION_UNAVAILABLE`。
  `AGENT_WECHAT_SEND_ENABLED=true` 现在要求 `AGENT_IDENTITY_KEY`。
- **新增接收 Spike**：`desktop-agent-wechat-receive-spike` /
  `npm run test:spike:m0:wechat-receive`，20 轮半自动“接收 → 去重 → 回复”，
  报告只保存会话名/探测文本哈希与长度。仅通过假源与假后端单测，未实机执行。
- **实机 BLOCKED 证据**：2026-11-29 对微信 4.2.1.9 取证仅 4 个 Qt 空壳节点
  （`Qt51514QWindowIcon` / `MMUIRenderSubWindowHW`），4.1.12.26 与 4.1.8.28 均仅
  3 个；2026-11-30 对 **4.1.8.107** 取证仅 **2 个**；2026-12-01 对 **4.2.1.11**
  取证仅 **3 个**（报告：`data/artifacts/wechat-uia-20261201/reports/wechat-uia-20261201-135643107534.json`），
  `WM_GETOBJECT(OBJID_CLIENT)=0`，窗口未注册 UIA 提供程序；开启
  讲述人后仍无变化。当前更像账号级限制，而非版本不足。按 ADR-011 未采用写
  `Weixin.dll` 内存的热激活方案。20 轮接收实机未执行，不能用模拟结果替代。
- **验证**：`npm run check:python` PASSED，**349 passed / 2 skipped**，覆盖率
  **90.71%**，`mypy src tests` 0 错误（注：UIA 微信接收 20 轮因上述空壳限制仍 BLOCKED，但下文视觉兜底接收与视觉自动回复闭环已取得实机 20/20 接收、2/2 视觉收发与单轮端到端 AI 问答通过证据）；真实 Windows 购物站点闭环仍 **NOT_EXECUTED**。

## 微信视觉接收链路（2026-12-04，已通过自适应布局与真实微信 4.x 20/20 实机验收）

针对微信 4.2.x 关闭 UIA 提供程序（`WM_GETOBJECT=0`）导致的接收阻塞，在不触碰跨进程读写内存或破解本地库红线的前提下，落地“窗口截图 + AI 视觉识别”兜底接收链路（模型调用保留在 Control Server，Python Agent 仅负责受限截图与帧差门控，符合 ADR-010 D2/D3/D9）：

- **Control Server 多模态视觉提取**：新增 `adapters/vision-chat-extractor.ts`
  （`OpenAiVisionChatExtractor` / `UnavailableVisionChatExtractor`）与
  `POST /api/v1/vision/chat-extract`（同步更新 `contracts/openapi.yaml`）；使用内置 `fetch`
  对接 OpenAI 兼容多模态接口（优先 `VISION_API_BASE`/`VISION_API_KEY`/`VISION_MODEL`，
  回落 `LLM_*`），默认失败关闭为 `503 VISION_NOT_CONFIGURED`，默认超时 `45,000 ms`；输出严格校验并区分左侧
  `peer` 来信气泡与右侧 `self` 已发气泡，显式忽略底部输入框/工具栏，气泡内容按不可信数据处理且不写入服务端日志。
- **Python 自适应窗口截图与帧差门控接收源**：`windows_backend.py` 新增内存 PNG 截图
  `capture_window_png` 与 `_capture_window_image`（针对最小化窗口明确报 `TARGET_WINDOW_MINIMIZED`，UIA 矩形异常时回退 Win32 `GetWindowRect` + `ImageGrab.grab`）；新增 `wechat_visual_source.py`
  （`WeChatVisualMessageSource`、`PillowImageProcessor`、`ControlServerVisualExtractor`）：
  `detect_chat_layout` 每帧扫描微信真实竖/横分隔线与面板跃变自动确定消息区和标题区（适配任意窗口尺寸、手动拖窄/拖宽分栏、暗/亮主题以及独立单聊弹窗，仍支持 `AGENT_WECHAT_VISUAL_MESSAGE_REGION` 显式覆盖）、黑屏/纯色失败关闭为 `CAPTURE_IMAGE_BLANK`、
  32×32 灰度像素差门控跳过未变化画面且在窗口缩放移位时自动重置门控、强校验只接入环回 `CONTROL_SERVER_HTTP_URL`、
  过滤 `self` 气泡后复用 `WeChatMessagePump` 去重与 HMAC 编码上送；由
  `AGENT_WECHAT_INGRESS_MODE=visual` 显式开启（默认仍为 `uia`）。
- **只读预检与 20 轮视觉接收 Spike**：新增 `wechat_visual_receive_spike.py`
  （`npm run test:spike:m0:wechat-visual-inspect` 只输出尺寸、`layoutMode`/`messageRegion` 与非黑像素比例、不保存图片；
  `npm run test:spike:m0:wechat-visual-receive` 半自动 20 轮验证，支持瞬态视觉错误重试与默认关闭的控制台级 `WECHAT_VISUAL_SPIKE_TRACE=1`）。
- **顺带修复**：`eslint.config.mjs` 的 `ignores` 补齐 `**/data/**`，防止本地运行生成的
  gitignored `data/browser-profile/` 触发 ESLint 误报。
- **实机验证通过（真实 Windows 11 + 微信 4.x + 腾讯云 Token Plan `hy4-flash`）**：
  - **预检**：`apps/desktop-agent-python/data/artifacts/desktop-agent/reports/wechat-visual-inspect-20261204-090034004101.json`（`1298×1537`、`layoutMode: "auto_dividers"`、`messageRegion: [0.3606, 0.0755, 0.99, 0.8484]`、`usable: true`、`nonBlackRatio: 1.0`）。
  - **2 轮试跑**：`wechat-visual-receive-spike-20261204-091157157993.json`（`2/2` 通过，`error_counts: {}`）。
  - **正式 20 轮接收验收**：`apps/desktop-agent-python/data/artifacts/desktop-agent/reports/wechat-visual-receive-spike-20261204-092416782515.json`（**`20/20`（100%）通过**、`reply_mode: "none"`、`error_counts: {}`、全部 20 轮去重拦截命中 `dedupe_suppressed: true`，报告不含明文会话名与聊天正文）。
- **微信视觉收发完整闭环（2026-12-04，代码、跨进程闭环集成与真实微信 4.x 联调通过）**：
  - **Control Server 直连问答与纯文本回复**：新增 `OpenAiAiQuestionAdapter`（受 `AI_QUESTION_PROVIDER=llm` 门控）、`ENABLE_DESKTOP_CHAT_REPLY=true` 与 `domain/chat-reply-format.ts`（`formatChatPlainText` 去除技术头尾并转微信纯文本，任务状态/来源/耗时仍保留在数据库与管理台）。
  - **Python 滚动防重放、视觉回复与 Win32 前台激活**：`WeChatVisualMessageSource` 新增 `incremental_only=True`/`skip_initial_messages=True`（跳过启动前历史、忽略自我回复上滚导致的旧气泡重现）；`VisualWeChatReplyHelper` + `windows_executor.py` 支持 `AGENT_WECHAT_SEND_MODE=uia|visual|auto`（视觉核验顶部会话标题防串线 + 布局定位输入框坐标发送）；`windows_backend.py` `activate()` 补齐 Win32 `ShowWindow`/`BringWindowToTop`/`SetForegroundWindow` 与 `AttachThreadInput` 前台锁回退，解决微信 4.2.x `WM_GETOBJECT=0` 下 UIA `set_focus()` 无法切前台的问题；新增 `wechat_identity.py`（`npm run helper:wechat-ids`）。
  - **实机与跨进程集成证据**：真实微信 4.x `reply_mode="visual"` 2 轮收发回执 **`2/2`（100%）通过**（`wechat-visual-receive-spike-20261204-104927695927.json`，两轮 `reply_sent: true`、`error_counts: {}`）；真实微信 4.x 端到端 `#助手 问AI：...` 自动识别、调用 Token Plan `hy4-flash` 解答并切回微信自动发送回复实测通过（无前缀聊天静默忽略）；跨进程闭环回归 `npm run test:integration:m2:visual-closed-loop`（`test/contracts` 10 通过、`@hos/control-server` **456 通过**、`desktop-agent-python` **349 通过 / 2 跳过**）全绿。20 轮视觉收+视觉发持久验收与排版精简后的二次实机复核待后续补测。

## 腾讯云 Token Plan API 接入与实时模型冒烟（2026-12-04）

- **已验证外部端点与模型**：
  - 腾讯云 Token Plan 密钥（`sk-tp-...`）对应端点为 `https://tokenhub.tencentmaas.com/plan/v3`（标准 `/v1` 会返回 `401002`）；其中 **`hy4-flash`** 实测同时支持文本结构化决策与多模态图片提取（`200 OK`）。
  - 标准 TokenHub Key 对应端点为 `https://tokenhub.tencentmaas.com/v1`，其中 `hy4-flash`、`kimi-k3`、`hy-vision-2.0-instruct` 均支持图片视觉提取。
  - 若宿主机开启 `NODE_USE_ENV_PROXY=1` 与 `HTTPS_PROXY`，需将 `tokenhub.tencentmaas.com` 加入 `NO_PROXY`，否则 Node `fetch` / Python `urllib` 会在 TLS 握手阶段断开。
- **自动 `.env` 加载与隔离**：`apps/control-server/src/server.ts` 启动时通过 Node 24 内置 `process.loadEnvFile` 自动读取仓库根目录 gitignored `.env`（可用 `HOS_DISABLE_DOTENV=1` 禁用，跨进程集成测试默认禁用以保持隔离）；新增模板 [`.env.example`](../.env.example)。
- **真实模型实时冒烟通过（合成测试输入，非真实站点；真实微信视觉接收已另见上节 20/20 通过）**：
  - `OpenAiLlmDecisionAdapter` 经真实 Token Plan `hy4-flash`（2,806 ms）返回结构化 `MOUSE_CLICK` 提议并通过五重 `validateProposal` 校验。
  - 真实 Control Server 进程自动加载 `.env` 后，Python `ControlServerVisualExtractor` 对合成中文聊天气泡截图调用 `/api/v1/vision/chat-extract`，经真实 `hy4-flash` 准确区分左侧 `peer` 与右侧 `self` 气泡。真实购物站点决策闭环（方案 B）仍未执行。

## 购物站点 Playwright 接入与真站验证（2026-12-04，代码、夹具闭环与苏宁真站 20/20 验证通过）

- **可插拔站点架构与严格解析边界**：
  - 新增 `adapters/shopping-site-profile.ts`（`ShoppingSiteProfile`、`normalizeRawShoppingCard`、`parseShoppingPrice`、`normalizeProductUrl`、`parseShoppingRating`），首期支持免登录低风控站点 **`suning`（苏宁易购）**，严格保留 `https:` 链接与 `ALLOWED_SHOPPING_DOMAINS` 允许域名门控，价格/字段解析不依赖 LLM。
  - 新增 `adapters/shopping-page-driver.ts`（`PlaywrightShoppingPageDriver`）：纯定位器交互（无 `page.evaluate`），支持默认无头模式（`SHOPPING_HEADLESS=true`，避免遮挡微信视觉截图）与可选演示窗口模式（`SHOPPING_HEADLESS=false` 固定于左上角）、默认直连绕过本地代理（`SHOPPING_BYPASS_PROXY=true`，规避宿主机 `HTTP_PROXY=127.0.0.1:7890` 导致国内站点断连）、等待价格文本实际渲染（防止空 `.def-price` 节点抢跑）及滚动懒加载触发、以及 `.no-result-tips` 空结果识别和 `LOGIN_REQUIRED` / `CAPTCHA_REQUIRED` 失败关闭检测。
  - 新增 `adapters/shopping-playwright-adapter.ts`（`PlaywrightProductSearchAdapter`，实现 `ProductSearchAdapter` 的 `open`/`search`/`extract`/`close`）与 `adapters/shopping-adapter-factory.ts`（`createShoppingProductAdapter`）；在 `config.ts` / `server.ts` / `.env.example` 完成 `SHOPPING_*` 环境变量接线与优雅关闭（默认未配置时保持 `UnavailableProductSearchAdapter` 失败关闭，不影响方案 B 决策循环接缝）。
- **离线夹具、20 轮查询测试与跨进程微信闭环**：
  - 新增离线购物夹具 [`tests/fixtures/shopping-page-fixture.html`](../tests/fixtures/shopping-page-fixture.html)（明确标注“测试夹具 · 非真实购物站点”，覆盖 6 类目 36 件商品、空结果与 `?blocking=login|captcha`）、`npm run test:spike:m3:shopping`（[`tests/integration/shopping-site-spike.mjs`](../tests/integration/shopping-site-spike.mjs)）与 `npm run test:integration:m3:visual-shopping-closed-loop`（[`tests/integration/visual-wechat-shopping-closed-loop.mjs`](../tests/integration/visual-wechat-shopping-closed-loop.mjs)）。
  - **离线夹具 20 轮**：`SHOPPING_FIXTURE=1 npm run test:spike:m3:shopping` **`20/20`（100%）通过**（`budgetViolations: 0`、`durationP95Ms: 862`）。
  - **跨进程微信视觉购物闭环**：`npm run test:integration:m3:visual-shopping-closed-loop` **PASSED**（视觉增量接收 `#助手 搜索 200元以内的无线鼠标，选3款，优先静音` → 真实 Playwright 检索夹具站 → 预算硬过滤与排名 → 视觉核验会话标题 → 发送 3 款比较回复，`state: "SUCCEEDED"`、`productsReturned: 3`、`repliesSent: 1`）。
  - **苏宁易购真站 20 轮验证**：`SHOPPING_SITE=suning` + `ALLOWED_SHOPPING_DOMAINS=suning.com` 实测 **`20/20`（100%）通过**（报告 `data/artifacts/reports/shopping-site-spike-20261204-133122.819Z.json`，覆盖 20 个不同日用数码关键词；`blockedByAuth: false`、`budgetViolations: 0`、`errorCounts: {}`、均值 `3,291 ms`、P50 `3,098 ms`、P95 `4,257 ms`、最大 `6,612 ms`）；抽样 100 条真实提取候选（`candidateAudit.sampleCount: 100`）全部通过结构校验（`structurallyValidCount: 100`，`rating: null` 按既定规则参与降级比较）。
  - **手机微信真机到苏宁自动回发实测（2026-12-05）**：手机端发送的自然检索指令触发真实微信 4.x 视觉接收 → Control Server Playwright 检索苏宁易购 → 预算过滤与排名 → 视觉核验标题并自动切回微信发送 3 款商品对比回复（任务 `665E2BFB` 蓝牙耳机、`5FA66202` 无线鼠标均 `SUCCEEDED`，返回 `https://product.suning.com/...` 真实商品链接，价格均 `<= ¥300.00`；注：本机代理 `127.0.0.1:7890` 开启全局代理时直点 `product.suning.com` 会受本地代理断连，需将 `*.suning.com` 设为直连或使用手机端打开）。同步修复了实机联调发现的四项问题：宽回复气泡误触 `72%` 水平分隔线阈值导致底部新消息被裁（改为 `90%` + `bot_clusters[-1]`）、Agent 重启后 `visual-seq-*` 撞库被判 `DUPLICATE`（改为 `visual-<session_id>-seq-<n>`）、Windows 控制台 `Ctrl+C` 与防 QuickEdit 冻结保护，以及自然中文指令（`搜索一下...`、`给我N款/N个推荐的结果`）和 `AssistantWorkflow` 入站结构化日志。
  - **仍待人工复核/实机联调项**：100 条真站候选的**人工逐条语义核对**、登录/验证码人工恢复后的继续执行实机，以及 AI 问答与商品查询在单窗口稳定性下的多轮连续交互复测。

## 当前结论

- 当前阶段：**M5 答辩准备的跨平台可开发部分完成（管理台补全、统计、离线夹具、
  交付文档），pywinauto Desktop Agent 迁移分支已合并进 main、代码层完成并通过 Windows
  质量门与 CI；M0 记事本基础操作已取得 20 轮 20/20 实机证据、鼠标动作已取得 20 轮 19/20
  实机证据；微信 4.x 发送与已发送消息读回已取得 20 轮 20/20 实机证据，微信 4.x 视觉兜底接收
  已取得 20 轮 20/20（`reply_mode=none`）及 2 轮 2/2（`reply_mode=visual`）实机证据，
  真实微信 4.x 端到端 AI 问答自动回复闭环与手机微信→苏宁易购真站比价自动回发闭环均已实机打通；
  M3 苏宁易购 Playwright 购物搜索已取得 20 轮 20/20 真站通过与跨进程视觉微信购物闭环集成通过；
  UIA 微信接收仍受 `WM_GETOBJECT=0` 阻塞，20 轮视觉收发联合验收、AI 页面真实 20 轮、100 候选人工标注核对与两秒急停/8 小时稳定性待补测**。
- 当前可运行能力：Control Server、SQLite、Agent WebSocket 与 Python Desktop Agent
  占位进程可联合运行；Fake AI、商品和聊天适配器可完成消息到回复的模拟闭环；Vue
  管理台提供任务监控、执行节点、统计看板三视图，可取消、可手动恢复中断/失败
  任务，并可两次确认触发紧急停止。
- 当前指令兜底能力：带命令前缀但无法处理的指令不再静默丢弃，而是按原因回复原会话——
  无法识别（`COMMAND_UNSUPPORTED`）与参数非法（`INVALID_ARGUMENTS`）回复当前支持的
  两种指令格式，策略拒绝（`POLICY_DENIED`）回复拒绝原因与"不代付款/下单"边界。
  无前缀的普通聊天和未受信任发送者**仍然静默丢弃**（避免打扰正常聊天、避免向陌生人
  确认机器人存在）。兜底提示为尽力而为：聊天通道不可用（默认
  `UnavailableChatReplyAdapter`）时记录 `warn` 日志但**不影响消息处理**，仍返回
  `IGNORED`。该行为使 `docs/10` 既有描述"策略拒绝→收到拒绝提示"首次成立。
- 当前 Python 迁移能力：已建立 Python 3.11/uv 工程、严格 WebSocket 1.0 协议模型
  和共享 fixture 测试；已实现注册、心跳、有上限重连、独立接收循环、串行命令队列、
  动作白名单、指令过期与有界去重、活动执行取消、两秒急停释放边界、日志脱敏及
  失败关闭执行器。Windows 基础执行器（白名单窗口激活、前台复核、剪贴板、按键组合、
  窗口截图、输入释放）已在目标 Windows 11 上通过记事本 20 轮 20/20 实机验证；
  鼠标动作（`MOUSE_MOVE`/`MOUSE_CLICK`/`MOUSE_DRAG`/`MOUSE_SCROLL` 语义定位，
  `MOUSE_CLICK_POSITION` 窗口相对坐标兜底且默认关闭）已完成契约、协议模型、执行器、
  pywinauto 后端、按键跟踪释放、Fake/模拟编辑器测试，并已在目标机取得
  **20 轮 19/20（95%）实机证据**（失败 1 轮为前台复核 fail-closed，未注入任何输入）；
  微信发送侧已按微信 4.x 控件树校准（`chat_input_field`、`current_chat_name_label`），
  并取得 **20 轮 20/20 发送 + 读回实机证据**；微信接收侧仍未实机校准。
  微信接收基础层已实现 HMAC 隐私标识、稳定指纹、内存去重和 WebSocket 上报循环，
  并提供不保存明文 Name/窗口标题的只读 UIA 控件树取证命令。
- 微信 UIA 读取来源 `wechat_source.py`（`WeChatUiAMessageSource` + 纯函数
  `extract_conversation`：严格消息列表提取、50 条上限、空标题回退到窗口标题）、剪贴板粘贴发送
  `windows_backend.send_chat_text` 与 `windows_executor` 的 `WECHAT_SEND_TEXT`（含前台复核、
  策略白名单 `wechat_process_name`）现已实现，并通过 mock 控件树/fake 后端单测。发送侧已在
  微信 4.x 实机校准：优先按 `chat_input_field` 定位、验证键盘焦点、验证粘贴结果后才回车；
  20 轮 20/20 发送 + 读回通过。接收侧已改为严格读取 `chat_message_list` 子树中的
  `ListItem`；真实消息条目结构仍未在可用控件树上校准。
- 控制服务器新增 `AgentGateway.requestDesktopCommand`（发送 + 等待 `desktop.command.result` +
  超时）、桌面 Agent 在线选择 `pickWeChatSendAgent`，以及真实 `DesktopAgentChatReplyAdapter`
  （fail-closed、无 `wechat.send` 代理即不可用），仅当 `enableDesktopChatReply` 显式启用；该
  闭环已通过 mock Agent 单测，未接真实桌面 Agent。
- 当前可靠性能力：任务硬超时中止、只读操作有限重试、启动中断恢复、命令执行中
  取消/急停可即时送达 Agent、Server/Agent 双重策略校验、日志脱敏和截图/trace
  保留清理。
- 当前统计与演示能力：成功率/耗时分位/错误分布报表端点与看板（含夹具声明）；
  断网可用的离线测试夹具页（六场景，明确标注“测试夹具”）；安装手册、用户手册、
  设计说明和答辩演示脚本齐备。
- 当前不可运行能力：真实 AI 页面 20 轮问答、微信视觉收+视觉发 20 轮持久统计、以及 100 条购物候选人工逐条标注核对与多开微信弹窗清理后的连续多轮稳定性复测。M3 苏宁易购 Playwright 搜索适配器已实现并取得 20/20（100%）真站查询、离线夹具闭环以及真实微信 4.x→苏宁搜货→自动回发实机（`665E2BFB`、`5FA66202`）通过证据；微信发送与已发送消息读回已于 2026-11-17 取得 20/20 实机证据（文件传输助手），微信视觉兜底接收已取得 20/20（`reply_mode="none"`）与 2/2（`reply_mode="visual"`）实机证据并单轮联调通过微信 `#助手 问AI` 全链路；Windows 基础输入/剪贴板/截图已在记事本取得 20/20、鼠标 19/20 实机证据。
- 当前验收范围：Node/Python 单元与契约测试、临时 SQLite、跨进程注册、心跳、服务
  重启重连、紧急停止，以及 M1 两小时持续连接（7,200,000 ms，2026-11-30 PASSED）；
  M2/M3 策略、去重、固定工作流、失败/取消和各 20 次
  Fake 闭环已通过模拟集成验证；M4 超时、重试、恢复、脱敏和清理路径已通过单元与
  模拟集成验证；M5 统计聚合、管理台新交互和离线夹具已通过单元、端点与 Playwright
  验证。当前统计数字只来自数据库/Fake/夹具，不代表真实站点成功率。
- 项目级验收状态：**不具备验收条件**。

## 已完成

### 设计与工程约束

- [x] 需求、架构、接口、实施、测试、安全风险和 Windows 环境基线文档。
- [x] 项目级 AI 开发守卫与 changelog 记录规范。
- [x] 禁止支付、凭据提取、验证码绕过和任意代码执行等安全边界。
- [x] 实现方向收口（ADR-009）：Windows 桌面自动化唯一实现方向为 Python 3.11 + pywinauto，
  C# Agent 已确定移除，不再保留为跨语言契约与回退基线；目录约束仅保留
  `apps/desktop-agent-python`。

### Python Desktop Agent 迁移（部分完成）

- [x] 建立 `apps/desktop-agent-python` Python 3.11/uv 工程和锁文件。
- [x] 使用严格模型覆盖 Agent/Server 双向 WebSocket 1.0 消息及六类桌面命令参数。
- [x] 复用 Node/Python 共享 JSON fixture，并覆盖未知字段、错误版本、非 UTC 时间、
  空 UUID、重复能力/按键和超大消息。
- [x] 实现 WebSocket 注册、welcome 校验、心跳、有上限重连和优雅退出。
- [x] 使用独立接收循环与串行命令队列，确保控制帧不被执行中的命令阻塞。
- [x] 默认执行器失败关闭为 `NOT_IMPLEMENTED`，急停后状态上报 `PAUSED`。
- [x] 实现 Agent 端动作白名单、十分钟有效期上限、指令过期与有界去重。
- [x] 实现活动执行取消、急停取消、两秒输入释放调用边界及 `BUSY` 活动指令心跳。
- [x] 实现与 Node/Python 规则一致的邮箱、URL 凭据、密钥赋值和长数字日志脱敏。
- [x] Python 质量门（Ruff format/lint、mypy strict、pytest）已在 Windows 主机实测通过：
  2026-11-29 全门复跑为 319 通过 / 2 跳过、覆盖率 92.48%，`mypy src tests` 0 错误
  （此前 2026-10-09 为 192 通过、91.71%）；该门已在 GitHub Actions 的 `windows-latest`
  **Python job** 上通过（CI run `36691157463`，当时为 127 项收集、覆盖率 92.39%）。
- [x] 修复质量门在 Windows 上的两处平台可移植性缺陷：`windows_backend.py` 的平台条件
  `type: ignore` 触发 `unused-ignore`，以及两处测试用 `str(Path)` 比较路径在 Windows
  分隔符下失配。该缺陷仅在 macOS 上不可见，此前“全部通过”的结论仅覆盖 macOS。
- [x] Python Agent 通过真实 Node/Python 进程的注册、服务重启重连和急停状态集成测试：
  先在 macOS 上完成，随后在 GitHub Actions 的 `windows-latest` 上以 Python job 实际运行
  （此前因 runner 未预装 `uv` 而失败，已由 CI run `36695036267` 验证转绿）。
- [x] 实现默认关闭的 pywinauto Windows 基础执行器；仅允许纯进程名白名单，窗口
  激活后按句柄和进程 ID 复核前台状态，支持剪贴板、按键组合和窗口截图。
- [x] 提供固定 20 轮记事本 M0 Spike 工具，记录环境、逐轮耗时、稳定错误码、成功率
  和脱敏截图；代码及 Fake 流程已验证。
- [x] 修复记事本 Spike 的窗口定位：改为**按窗口句柄锁定本次启动的新窗口**。第四轮实机诊断
  证明标题不可用作定位依据——Windows 11 商店版记事本以**文档第一行**作为未保存文档的标题，
  运行自身输入的 `M0-NOTEPAD-SPIKE-01` 会把标题从 `无标题 - Notepad` 改成
  `*M0-NOTEPAD-SPIKE-01 - Notepad`，因此迭代 1 输入完成后标题条件永不命中（这解释了
  20 轮 `TARGET_WINDOW_NOT_FOUND` 与"迭代 1 耗时约为其余两倍"的时间线）。现行规则：
  运行前必须无记事本窗口（`NOTEPAD_WINDOWS_ALREADY_OPEN`，且不启动新进程）→ 只接受连续
  多次轮询稳定且标题非空的新窗口 → 由 `executor.pin_target` 按句柄与进程 ID 锁定，每轮
  复核存活（失效为 `TARGET_WINDOW_LOST`）→ 跑满 20 轮前先复核一次。`find_window` 的错误码
  细分为 `TARGET_WINDOW_NOT_FOUND` / `MULTIPLE_TARGET_WINDOWS`，作为不锁句柄时的回退路径。
  同时修正急停释放：不再注入从未按下过的鼠标按键抬起事件（该事件在 Win11 WinUI 应用中会
  弹出右键菜单并抢占焦点）。该行为已由注入式单元测试验证，尚未取得真实 Windows 20 轮成功率。
- [x] 实现微信消息接收基础层：HMAC 会话/发送者标识、无稳定 ID 指纹、有界去重、
  发布失败重试和 Agent WebSocket 主动上报；并新增 `wechat_source.py` 的 `WeChatUiAMessageSource`
  与 `extract_conversation`（可见文本抽取、50 条上限、空标题回退），经 mock 控件树单测验证，
  真实控件定位待校准。
- [x] 提供微信 UIA 只读取证工具；最多记录 2000 个结构节点，Name 和窗口标题使用
  临时 HMAC，节点上限或读取异常明确标记 `truncated`。
- [x] `windows_backend.send_chat_text` 与 `windows_executor.WECHAT_SEND_TEXT`：定位最低
  Edit/Document 控件、剪贴板粘贴 `^v` + `Enter`，发送前经 `wechat_process_name` 白名单与
  前台复核；`WECHAT_READ_NEW_MESSAGES` 改为触发一次增量 poll（dispatcher trigger event），
  不执行桌面输入。
- [x] `config` 新增 `wechat_ingress_enabled` / `wechat_send_enabled` / `wechat_process_name` /
  `identity_key` 开关与校验，`from_environment` 按开关声明 `wechat.read` / `wechat.send` 能力。
- [x] 控制服务器 `AgentGateway` 新增 `requestDesktopCommand`（发送 + 等待结果 + 超时）、
  `resolvePendingCommand` / `failPendingCommandsForSession` / `pickWeChatSendAgent`；
  `app.ts` 新增 `enableDesktopChatReply`，启用时注入真实 `DesktopAgentChatReplyAdapter`
  （fail-closed），默认仍 `UnavailableChatReplyAdapter`。
- [x] 在 Windows M0 环境验证 pywinauto 基础执行器：2026-10-04 记事本 Spike A **20 轮 20/20
  通过**（目标 Windows 11 build 26200、1920×1080、缩放 100%），覆盖窗口激活、前台复核、
  Ctrl+A/Ctrl+V、剪贴板写入与读回、编辑区文本读回、窗口截图与每轮输入释放；报告
  `error_counts` 为空、20 张截图尺寸恒为 913×583（目标窗口，非全屏），并已由操作者
  人工目视复核通过（均为目标窗口、内容为固定 Spike 文本、无目标外输入、无残留按键按下）。
- [x] 修复急停释放的输入注入缺陷并复验记事本 Spike A：`release_inputs` 原先无条件给
  SHIFT/CTRL/ALT/LWIN/RWIN 注入“抬起”事件，而这些键并未被按下。2026-10-09 实测证明这种
  “空抬”事件会让 Windows 11 记事本丢失**编辑区键盘焦点**，使其后每轮的 `Ctrl+A`/`Ctrl+V`
  全部落空（剪贴板读回是独立通路、仍然通过，因此只表现为 `TEXT_VERIFICATION_FAILED`），
  真实成功率降到 1/20。修复为只释放 `GetAsyncKeyState` 报告为按下的修饰键，与既有鼠标
  “只释放确实按下的键”原则一致。修复后当日复验 **20 轮 20/20 通过**
  （报告 `notepad-spike-20261009-171639502077.json`：`error_counts` 为空、`setup_error` 为
  `null`、逐轮 1945–2176 ms、20 张截图尺寸恒为 1440×750（目标窗口，非全屏），已人工目视
  复核）。该 key-up 循环早于 2026-10-04 的 20/20 记录，故属**被环境变化触发的潜在缺陷**
  （商店版记事本焦点行为），不是代码回归。
- [x] 实现鼠标动作：契约（`packages/contracts`、共享 fixture）、Python
  协议模型与动作白名单、执行器分支、pywinauto 后端（`pywinauto.mouse` + `SetCursorPos`
  读回）、控件相对偏移与窗口内落点校验、`UI_ELEMENT_AMBIGUOUS`/`UI_ELEMENT_OUT_OF_VIEW`
  错误码、跨进程拖拽拒绝、坐标兜底开关 `AGENT_COORDINATE_MOUSE_PROFILE`（默认关闭，
  校验前台窗口、窗口内坐标、分辨率与 DPI 四重条件）。
- [x] 鼠标动作的按键安全：后端跟踪拖动期间按下的鼠标键（带锁），急停只释放确实按下的键，
  并避免历史缺陷中"注入未按下按键的抬起事件导致 WinUI 弹出右键菜单"的行为；
  已由注入式单元测试覆盖。
- [x] 提供固定 20 轮的记事本鼠标 Spike 工具（`npm run test:spike:m0:notepad-mouse`）：
  逐轮读回验证固定探测点下的指针位置、点击插入位置（35% 与 75% 高度的单调性）、
  坐标点击与语义点击的等价性、拖拽选区字符数、滚轮前后探测点字符位置与归一化行号，
  并记录显示档、逐轮耗时、错误码计数与目标窗口截图。
  该工具的验证逻辑已由模拟记事本编辑器的跨平台测试证明有效。
- [x] 在目标 Windows 机完成鼠标 Spike 实机验证：2026-10-04 **20 轮 19/20（95%）通过**
  （目标 Windows 11 build 26200、1920×1080、缩放 100%、Python 3.11.6、pywinauto 0.6.9），
  报告 `apps/desktop-agent-python/data/artifacts/desktop-agent/reports/notepad-mouse-spike-20261004-085330813192.json`
  （`npm run test:spike:*` 用 `uv run --directory` 启动，相对 artifact 路径因此落在应用目录下）。
  唯一失败为第 6 轮 `TARGET_WINDOW_MISMATCH`：激活后前台复核未通过，**在注入任何输入之前
  拒绝执行**（该轮 `diagnostics` 为空，未执行任何点击/拖拽/滚动），第 7 轮起自动恢复。
  逐轮诊断高度可复现：`selectedCharacters` 恒为 182、`scrollIndices` 恒为
  `3509/3119/3511`、`documentLength` 恒为 3899；`caretIndices` 18 轮为 `3512/3769/3769`
  （第 1 轮冷启动为 `3535/3769/3769`）。19 张截图尺寸恒为 913×583（目标窗口，非全屏）。
  已由操作者人工目视复核通过（均为目标记事本窗口、标记出现在文档中、无目标外输入）。
- [ ] 鼠标 Spike 的第二次独立 20 轮重复（用于复现性证据；当前仅一次 19/20）。
- [ ] 在 Windows 实机实现并验证微信 Adapter（Spike B）。
- [ ] 在 Windows 实机验证真实输入释放在两秒内完成。
- [ ] Python Agent 完成 Windows 实机验收，确立为唯一 Desktop Agent 实现（C# 链路已随 ADR-009 移除，无需替代）。

### M1：工程骨架（两小时稳定性与重连已通过）

- [x] npm workspaces。
- [x] Node.js 24 LTS 和 npm 11 版本约束。
- [x] TypeScript 严格配置。
- [x] ESLint、Prettier、EditorConfig 和统一 `npm run check`。
- [x] 质量门分层：`npm run check` 只依赖 Node.js 与 Python（Node/Python 格式、静态检查、
  构建、单元/契约测试 + Python Agent 集成回归）；`npm run check:all` 已与 `npm run check`
  等价（C# 链路与 CI `dotnet` job 已随 ADR-009 移除）。
- [x] 精确依赖版本和 `package-lock.json`。
- [x] GitHub Actions Node.js 24 CI。
- [x] Control Server Fastify 应用工厂和启动入口。
- [x] `GET /health` OpenAPI 契约实现。
- [x] 默认监听 `127.0.0.1:7070`，认证完成前拒绝非回环监听。
- [x] 健康检查和服务配置单元测试。
- [x] .NET 10 solution、跨平台 Desktop Agent Core 和 Console Host（C# 资产，已随 ADR-009 移除）。
- [x] SQLite 两阶段 migration，覆盖 Agent、命令、消息、任务、步骤和确认实体。
- [x] Fastify 与 Desktop Agent JSON 结构化日志。
- [x] WebSocket 1.0 严格契约、Agent 注册、心跳、离线状态和重复连接替换。
- [x] Agent 有上限的指数退避重连。
- [x] 指令过期检查、去重、单 Agent 串行执行、任务取消和紧急停止。
- [x] Windows 桌面动作占位执行器，未执行动作明确返回 `NOT_IMPLEMENTED`。
- [x] Node/Python 共用 JSON fixtures 和跨语言契约测试（C# 消费测试已随 ADR-009 移除）。
- [x] Node 与 Python format、build、test CI 配置（.NET 步骤已随 ADR-009 移除）。
- [x] Node.js 24.21.0 下完成干净安装和完整 `npm run check`。
- [x] 81 项自动化测试通过：Control Server 40 项、TypeScript 契约 4 项（C# 37 项已随 ADR-009 移除）。
- [x] Fake 集成验证：注册、心跳、服务重启重连、紧急停止和 `PAUSED` 状态。
- [x] GitHub Actions 的 Node 和 Windows 作业在修复干净检出后实际通过（Windows .NET job 已随 ADR-009 移除）。
- [x] **M1 两小时持续连接稳定性**（2026-11-30）：`npm run test:stability:m1`
  PASSED；真实 Node/Python 进程完成注册、服务重启重连、急停 `PAUSED` 后持续心跳
  **7,200,000 ms**。日志：`data/artifacts/m1-stability-20261129.log`。该测试不包含
  真实桌面 UI；真实 Windows 执行器的两秒急停释放仍属 M4 未验证项。

### M2：AI 问答闭环（跨平台代码与模拟验证完成，真实集成未验证）

- [x] 受信任发送者和命令前缀策略，默认白名单为空并失败关闭。
- [x] 严格 `chat.message.received` Node/Python 契约和已注册 Agent 事件入口。
- [x] SQLite 持久化消息去重，不重复创建或执行任务。
- [x] 规则意图解析、禁止动作拦截和固定 AI 问答工作流。
- [x] AI 问答与聊天回复 Adapter 接口、失败关闭默认实现和测试 Fake。
- [x] AI 页面 Playwright Adapter 代码、配置与启动装配（2026-11-30）：
  `PlaywrightAiPageDriver` + `PlaywrightAiQuestionAdapter`、`playwright@1.63.0`
  运行时依赖、`AI_PAGE_*` 配置校验与 `server.ts` 注入；真实 DeepSeek 单轮冒烟
  通过（回答 “2”，11.7s），带 AI 配置的 Control Server 启动冒烟 `/health` 通过。
- [ ] **AI 页面 20 轮真实问答（2026-11-30，未通过/BLOCKED）**：第一次 9/20 后
  第 10 轮 `SITE_LAYOUT_CHANGED`、第 11 轮 `LOGIN_REQUIRED`；重新登录后 0/2 再次
  被踢回登录页；全新专用账号 + 独立 Profile 第三次 4/5 后第 5 轮 `CAPTCHA_REQUIRED`
  （诊断 `hasCaptcha=true`）；同一会话复用后第三个新账号第 1 轮即
  `CAPTCHA_REQUIRED`（0/1）。DeepSeek 在短时自动化后退出登录或触发验证码，未尝试
  绕过。报告：
  `data/artifacts/reports/ai-page-spike-20261130-100512.575Z.json`、
  `...-101538.654Z.json`、`...-102948.567Z.json`、`...-103408.922Z.json`。
  **不得表述为 20 轮通过；已停止创建/切换账号。**
- [x] **AI 页面本地夹具 20/20**（2026-11-30，**夹具验证**）：
  `tests/fixtures/ai-page-fixture.html` + `AI_PAGE_FIXTURE=1`，真实
  `PlaywrightAiQuestionAdapter` + 合成聊天事件 + Fake 回复 Adapter；单轮约
  1.84–2.18 s，报告 `data/artifacts/reports/ai-page-spike-20261130-103807.264Z.json`
  （`mode: "fixture"`）。该结果验证 Adapter/工作流/20 轮循环，**不代表真实站点**。
- [x] 控制服务器 `AgentGateway.requestDesktopCommand`（发送 + 等待 `desktop.command.result`
  + 超时）与 `pickWeChatSendAgent`；真实 `DesktopAgentChatReplyAdapter`（fail-closed，无
  `wechat.send` 代理即 `AGENT_UNAVAILABLE`、非 `SUCCEEDED` 即 `DESKTOP_ACTION_FAILED`），
  仅当 `enableDesktopChatReply` 显式启用，默认仍 `UnavailableChatReplyAdapter`；经 mock Agent
  单测与集成用例验证。
- [x] 任务/步骤查询、状态筛选、运行中取消 API。
- [x] Vue 管理台任务列表、步骤时间线、结果、错误和取消操作。
- [x] 桌面与移动视口 Playwright UI 验证。
- [x] 标准问答连续 20 次 Fake 闭环成功，重复消息不重复执行。
- [x] 当前自动化验证共 115 项通过：Control Server 71 项、TypeScript 契约 5 项、
  Operator Web Playwright 2 项（C# 37 项已随 ADR-009 移除，历史峰值）。

### M3：商品查询闭环（跨平台代码与模拟验证完成，真实集成未验证）

- [x] 商品关键词、最高预算、候选数量和偏好的确定性解析。
- [x] 统一消息去重与 AI/商品意图分派。
- [x] 打开站点、搜索和抽取候选的分阶段 Adapter 接口及失败关闭默认实现。
- [x] 标题、价格、HTTPS 链接、允许域名、评分、店铺、销量、属性和采集时间校验。
- [x] 排序前预算硬过滤，以及偏好、评分、销量、价格固定权重的稳定排序。
- [x] 固定八步商品工作流、三款比较回复和任务/步骤持久化。
- [x] 缺少必要参数时进入 `WAITING_FOR_INPUT` 并回复缺失字段。
- [x] 登录失效和验证码进入 `WAITING_FOR_HUMAN`，不自动绕过。
- [x] Vue 管理台展示商品排名、字段、来源、采集时间和原始链接。
- [x] 正常、非法字段、超预算、重复消息、失败、待人工、取消和连续 20 次 Fake
  闭环测试。
- [x] 当前自动化验证共 155 项通过：Control Server 109 项、TypeScript 契约 5 项、
  Operator Web Playwright 4 项（C# 37 项已随 ADR-009 移除，历史峰值）。

### M4：可靠性与安全（跨平台代码与模拟验证完成，真实环境项未验证）

- [x] 按任务类型的硬超时（AI 问答 90 秒、商品搜索 120 秒），等待人工/补参状态
  不计时。
- [x] 工作流内超时中止，`TaskReaper` 周期扫描兜底并记录 `TASK_TIMED_OUT`。
- [x] 有限重试策略：仅 `ai.ask`、`product.open/search/extract` 只读操作和瞬时
  错误码（`ADAPTER_TIMEOUT`、`NETWORK_ERROR`、`SERVICE_UNAVAILABLE`、
  `TEMPORARY_UNAVAILABLE`）可重试，默认最多 2 次、指数退避；聊天发送等非幂等
  动作永不重试。
- [x] 取消与中断恢复：控制服务器启动时把活动态任务置为 `INTERRUPTED`
  （`RECOVERY_AFTER_RESTART`），不自动重放；管理员显式调用
  `POST /api/v1/tasks/:taskId/recover` 才以新任务重放。
- [x] Desktop Agent 独立策略校验：动作白名单、命令有效期上限（默认 10 分钟），
  与 Control Server 构成双重策略；`AGENT_ALLOWED_ACTIONS` 环境变量可配置。
- [x] Node（`redactText`/`redactValue`/`redactError`）日志脱敏，覆盖邮箱、URL 凭据、
  密钥赋值、长数字和敏感键整体遮蔽（C# `LogRedactor` 同逻辑，已随 ADR-009 移除）。
- [x] 截图/trace 保留策略：按保留期（默认 7 天）过期，再按总量预算（默认
  500MB）最旧优先淘汰；`ArtifactCleanupService` 周期清理且只扫描配置目录。
- [x] 禁止动作拦截扩充：下单/发红包及五类英文危险指令模式。
- [x] 超时中止、重试 attempt 递增、恢复全流程、脱敏和清理的单元与模拟集成测试。
- [x] 修复 Agent 接收与执行串行缺陷：接收循环持续排空服务端帧，命令经
  `Channel` 由单一 worker 串行执行，执行期间到达的 `task.cancel` /
  `system.emergency-stop` 能立即中断在执行命令；重连退避对取消安全，外部
  停止不再抛出未处理异常。
- [x] 当前自动化验证：Control Server 189 项、TypeScript 契约 5 项（C# 58 项已随 ADR-009 移除，历史峰值）
  （含 3 项 Agent 执行中取消/急停回归测试）全部通过，覆盖率高于全局门槛。

### M5：答辩准备（跨平台可开发部分完成，真实环境项未验证）

- [x] 管理台补全：任务监控/执行节点/统计看板三视图；Agent 列表、版本、能力、
  最近心跳与在线状态；状态筛选由 5 项补齐到 8 项。
- [x] 紧急停止改为两次点击确认（4 秒窗口）防误触，对全部节点生效。
- [x] FAILED/INTERRUPTED 任务可在详情中“重新执行”，基于原请求创建新任务，
  中断任务不自动重放。
- [x] 统计纯域：成功率（分母为成功+失败，零分母返回 `null`）、耗时分位
  （nearest-rank 的 P50/P95）、终态错误分布（缺失归 `UNSPECIFIED`）。
- [x] `GET /api/v1/statistics` 报表端点（`from`/`to`/`type` 过滤），OpenAPI
  同步，并补齐契约原缺失的 `/api/v1/tasks/{taskId}/recover`。
- [x] 统计看板含总体/AI 问答/商品查询三卡片、错误分布条形图和固定夹具声明。
- [x] 离线测试夹具 `offline-demo.html`：零依赖单文件、断网可 `file://` 打开、
  六场景（就绪/AI/商品/策略拒绝/急停/夹具统计）、自动播放与键盘切换；红白
  警示条、水印和 fixture 域名明确标注“测试夹具”。
- [x] 交付文档：[`09-installation-guide.md`](09-installation-guide.md)、
  [`10-user-manual.md`](10-user-manual.md)、
  [`11-design-overview.md`](11-design-overview.md)、
  [`12-demo-script.md`](12-demo-script.md)。
- [x] 指令兜底提示：新增纯域模块 `domain/command-notice.ts`（拒绝原因 → 回复文本或
  静默）、`AssistantWorkflow` 注入 `chatReplyAdapter` 与日志器按原因回复原会话、
  `ChatReplyRequest.taskId` 改为可选并由桌面适配器生成关联 id；单元测试覆盖
  回复/静默/重复消息/通道不可用四类路径。该能力为模拟验证（Fake 聊天适配器），
  未接真实微信。
- [x] 自动化验证：Control Server 229 项（M4 基线 189 + 统计域 14 + 端点 4 +
  微信桌面桥接 10 + 指令兜底提示 12）、Operator Web Playwright 12 项；真实环境
  步骤在文档中仅占位。

## 未完成

### M0：技术验证（部分完成）

- [x] 记事本 Windows 基础操作 20 轮实机验证：**20/20 通过**（2026-10-04，目标 Windows 11
  build 26200、1920×1080、缩放 100%）。报告
  `data/artifacts/m0/reports/notepad-spike-20261004-043759360660.json`：`error_counts = {}`、
  单轮 1.6–11.6 s（均值 2.2 s）、20 张截图尺寸恒为 913×583；报告不含测试文本。
  已由操作者人工目视复核截图与最终桌面状态，均符合 `docs/07` §12 的复核项。
  该项属于 M0 三条 PoC 路径中的"Windows 基础操作"一条。
- [x] 微信 UIA 发送与已发送消息读回 20 轮实机验证：**20/20（100%）通过**（2026-11-17，
  微信 4.x `Weixin.exe`、Windows 11 build 26200、2560×1600、DPI 144、Python 3.11.18、
  pywinauto 0.6.9）。报告
  `C:\automation-data\artifacts\reports\wechat-spike-20261117-132448514655.json`：
  `error_counts = {}`、单轮 369–410 ms（均值 386.8 ms）、每轮 `observed_matches = 1`。
  本项证明“定位会话标题 → 定位并聚焦 `chat_input_field` → 粘贴 → 读回消息区”链路可用；
  操作者目视复核消息条数尚未补记。发送侧通过不等同于接收侧通过。
- [ ] 微信 UIA 收发连续测试（Spike B，M0 退出标准中必须通过的一项）：**接收侧未通过**。
  2026-10-05 对 4.1.15.13 的只读取证只见 Qt 无障碍空壳（`Qt51514QWindowIcon`、
  `MMUIRenderSubWindow`），热激活与读库两条路线均需读写进程内存、超出安全边界（ADR-011）；
  2026-11-17 在微信 4.x 上取得 152 节点、`truncated=false` 的控件树并完成发送，说明可用性
  随版本变化，ADR-011 需按新证据复核。仍需第二个账号或手机端发消息，验证“读取 → 去重 → 回复”。
- [x] 记事本鼠标 Spike A2（20 轮）实机执行：**19/20（95%）通过**，1 次失败为前台复核
  fail-closed（未注入输入）；报告与逐轮诊断见"Python Desktop Agent 迁移"小节。
  第二次独立 20 轮重复仍待执行。
- [ ] AI 页面 Playwright 问答（Spike C）。
- [x] 购物网站搜索与商品提取（Spike C — 苏宁易购 `suning` 20/20 通过，P95 4,257 ms，0 预算越界）。
- [ ] Windows 实机、分辨率、DPI、软件版本记录（已取得部分证据：Spike A 报告给出系统
  build、Python/pywinauto 版本、分辨率与 DPI；目标应用与站点版本仍未冻结）。
- [ ] 三条 PoC 路径的 20 次重复运行和成功率统计（已完成 1 条：Windows 基础操作 20/20；
  鼠标动作另计一次 20 轮 19/20，属同一台机器的记事本 Spike，不等同于三条 PoC 路径中的微信
  或浏览器路径）。
- [ ] 记事本 Spike A 前四轮失败均已定位并修复（代理上下文无 UIA、多窗口歧义、运行前残留
  实例、标题被文档内容改写导致条件失效），第五轮通过；失败报告保留在
  `data/artifacts/m0/reports/` 供追溯。

### M1：剩余验收（真实执行器急停未验证）

- [x] 执行 `npm run test:stability:m1`，完成 Agent 两小时持续连接验证：
  **PASSED**（2026-11-30，7,200,000 ms，`result: "passed"`）。
- [x] 在 Windows 11 主机验证 Desktop Agent 运行和服务重启恢复：同一次真实
  Node/Python 进程集成测试通过。
- [ ] 接入真实 Windows 执行器后验证紧急停止在两秒内释放全部输入（属 M4 真实
  执行器验收，当前仍未实测）。

### M2：剩余真实集成与验收（未验证）

- [ ] Windows 微信 UIA 新消息读取 Adapter。
  （代码已实现：`wechat_source.py` 的 `WeChatUiAMessageSource` 与 `extract_conversation`，
  仅经 mock 控件树单测。标题控件已取证为 `current_chat_name_label`，消息区为
  `chat_message_list`；`extract_conversation` 已改为严格读取消息列表子树中的
  `ListItem`，真实消息条目结构仍未按可用控件树校准。）
- [ ] 目标 AI 页面的真实 20 轮验证。
  （本地夹具 20/20 已通过；真实 DeepSeek 因登录失效/验证码风控 BLOCKED：9/20、
  0/2、4/5、0/1 四次尝试。夹具结果不能替代真实站点；不绕过登录/验证码。）
- [ ] Windows 微信 UIA 文本回复 Adapter。
  （代码已实现：Node `desktop-agent-chat-reply-adapter.ts` 经 `AgentGateway.requestDesktopCommand`
  发送 `WECHAT_SEND_TEXT` 并等待结果，仅经 mock Agent 单测，未接真实桌面 Agent。
  Python 发送路径已按微信 4.x 取证结果改用 `chat_input_field`，并在回车前验证键盘焦点与
  粘贴结果（失败关闭），已通过 20/20 发送 + 读回实机 Spike；Node 到真实桌面 Agent 的
  接线仍未验证。）
- [ ] 登录失效后的人工恢复与继续执行。
- [ ] 目标 Windows、微信和 AI 页面标准问答连续 20 次成功率验证。

### M3：真实集成与验收（部分完成）

- [x] 冻结目标购物站点、允许域名（`suning` / `suning.com`，免登录无支付测试需求；`rating: null`）。
- [x] 目标购物站点 Playwright 搜索与字段抽取 Adapter（`PlaywrightShoppingPageDriver` + `PlaywrightProductSearchAdapter` + 离线夹具 + 跨进程视觉微信闭环）。
- [ ] 登录或验证码人工处理后的继续执行入口（代码已实现遇登录/验证码转 `WAITING_FOR_HUMAN`，真实人工接管复跑未演练）。
- [ ] 使用 100 个人工标注候选验证字段抽取准确率不低于 95%（真站 100 条候选已导出并全部通过结构校验，待人工逐条标注核对）。
- [x] 在目标站点执行 20 个查询并验证成功率不低于 90%（苏宁易购实机 20/20 = 100%，P95 4,257 ms，0 预算越界）。

### M4：剩余真实环境项（未验证）

- [ ] pywinauto 前台进程和目标窗口双重检查。
- [ ] 适配器版本和页面变化诊断的真实页面验证。
- [ ] 两秒紧急停止在真实 Windows 执行器上实测。
- [ ] 八小时持续稳定性测试。
- [ ] 超时、重试、恢复和保留清理策略在真实 Windows/站点环境验收。

### M5：剩余真实环境项（未验证）

- [ ] Windows 全链路 E2E。
- [ ] 完整闭环备份视频。
- [ ] 目标软件版本和专用演示账号固化。
- [ ] 基于真实环境的成功率、耗时和错误分布实验数据（须含版本/日期/网络/样本量
  四要素），当前仅有 Fake/夹具数据。

### M6：方案 B 决策层（部分完成 · 跨平台模拟验证）

设计已冻结（ADR-010、[`14-plan-b-design.md`](14-plan-b-design.md)）。截至 2026-10-23，
已完成**可跨平台验证的基础切片**（OBS-01、LLM-01、TRACE-01、LOOP-01、BUDGET-01、SAFE-01
的纯逻辑侧），以 Fake LLM 与注入式 `observe/execute/verify` 通过 20 项单测与集成断言
（`changelog/2026-10-23-m6-decision-foundation.md`）。**真实环境侧（Python 执行器、真实模型、
站点成功率、管理台轨迹）仍待后续任务**。以下打勾项为本次"模拟验证"完成，未打勾项仍属未开发/未验证。

- [x] 观察层（域侧）："结构树 → 受限文本表示"转换（`summarizeTree`）、节点 HMAC 脱敏、
  超限显式 `truncated`；`DESKTOP_INSPECT_TREE` 写入 Node 与 Python 双端契约。
- [x] 观察层（Agent 执行侧，2026-10-24 模拟验证）：节点预算（默认 1000，列表页建议 400）、
  深度上限、单次 UIA 调用超时（默认 5s）、进程级排除、字符串卫生、只读不注入输入、
  结果经 `observation` 回传；`rebuildTree` 还原扁平载荷。
- [x] Agent 动作白名单补齐 `DESKTOP_INSPECT_TREE`（2026-11-29）：此前默认策略会在
  执行器之前把观察命令判为 `POLICY_DENIED`；现 `ALL_DESKTOP_ACTIONS` 与
  `AGENT_ALLOWED_ACTIONS` 均接受该动作，并补策略单测。真实观察采集仍未验证。
- [x] LLM 动作提议适配器（OpenAI 兼容，内置 `fetch`，D9 不新增 npm 包），默认失败关闭为
  `DECISION_NOT_CONFIGURED`；附 `FakeLlmDecisionAdapter` 供离线/测试。
- [x] Control Server 决策循环 `AgentDecisionLoop` 与五重校验链
  （Schema → 白名单 → 参数范围 → 策略 → 目标允许列表），拒绝的提议被丢弃而非"修补"。
- [x] 确定性 verifier 接口与"执行结果 + verifier 通过"驱动终止；成功由 verifier 判定而非模型自述。
- [x] 三重预算（轮次/wall-clock/token）与 `DECISION_BUDGET_EXHAUSTED` 终止路径；
  预算默认数值为跨平台占位，待真实成本冻结。
- [x] 决策轨迹实体 `DecisionTrace`（脱敏 proposal、actionType、rejectionCode、token 消耗），
  供回放与审计；回放须复用同一校验链。
- [x] 决策轨迹持久化与回放（2026-11-02 模拟验证）：`decision_traces` 表 + 仓储 +
  `GET /api/v1/tasks/{taskId}` 的 `decisionTraces`；`ReplayLlmDecisionAdapter` 复现
  相同的校验/执行动作序列，被拒提议保持同码被拒，缺轮报错不跳过。
- [x] 提示注入防线（SAFE-01 逻辑侧）：提议文本经禁止支付/转账/下单/绕过验证码/Shell 等
  正则拦截；观察文本以 `<untrusted-ui-observation>` 分隔符标注为数据，落库视图为 HMAC token。
- [x] 观察表示两个边界（2026-11-02 修正）：Prompt 视图保留受限原文（模型可用），持久化视图
  为 HMAC token（记录不泄露），由同一次采集产出；渲染时折叠空白、剥离尖括号、四项上限显式截断。
- [x] 真实驱动层（2026-11-02 模拟验证）：`AgentObservationAdapter` 与 `AgentCommandExecutor`
  经 `AgentGateway.requestDesktopCommand` 下发，失败关闭映射 AGENT_UNAVAILABLE /
  ADAPTER_TIMEOUT / POLICY_DENIED 等；观察失败转 `WAITING_FOR_HUMAN`，取消转 `CANCELLED`。
  以假 dispatcher 通过 20 项测试，**未在真实 Agent 链路上跑通**。
- [x] 购物主路径可切换接缝：`ProductSearchWorkflow` 支持可选 `decisionStrategy`+`decisionDrivers`，
  齐备时把步骤 3-5 改走决策循环；经典站点适配路径默认不变，`app.ts` 默认不注入（失败关闭）。
- [x] 确定性 verifier 实现（2026-11-02）：`verifyProductCandidates` 返回
  `{ passed, products, reason }`，空候选/超预算/字段非法都判"尚未完成"而非报错，
  让循环继续观察；与经典路径共用 `product-ranking`，两条路径不会判定分歧。
- [x] 循环装配与门控（2026-11-02）：`resolveDecisionLoopWiring` 六项依赖齐全才启用，
  否则回落经典路径并记录 `reason`；`decisionDrivers` 由"单个实例"改为**按任务工厂**，
  避免任务 B 验证任务 A 的屏幕。
- [ ] 观察层真实采集验证：在 `docs/07` 环境对真实浏览器商品列表页执行一次
  `DESKTOP_INSPECT_TREE`，记录节点数/耗时/截断率，据此冻结 `maxNodes` 默认值
  （列表页 400 目前是推断值）；超时行为也仅用假 wrapper 验证，真实卡死未复现。
- [ ] 商品行抽取器 `product-row-extractor.ts` 的**真实站点校准**：当前是基于价格正则的
  启发式，从未在真实店铺页面运行；无链接时用首个允许域名兜底（`source: "uia-tree"` 可辨识），
  真实链接抽取需随站点冻结一并完成。
- [ ] 观察层：视觉兜底路径（截图 + 多模态模型），模型型号未冻结。
- [ ] 意图解析补足（D10）：仅在正则解析失败时追加一次 LLM 解析，结果走业务范围与策略
  校验；受理判定仍由规则完成。
- [ ] 提示注入防线 `docs/05` §5.1 五类载体注入**测试集**与真实通道侧的注入演练。
- [ ] 快捷路径保留与双向切换（定位失效转决策循环、演示异常切回快捷路径）。
- [ ] 管理台展示决策轨迹、每任务 token 消耗、两类执行路径的区分。
- [ ] 预算具体数值经实测后冻结，写入 `docs/03` 与 `docs/06` §3.2。
- [ ] 目标站点上决策循环闭环成功率 >= 90%（20 次查询）并记录决策轮数 P50/P95（需真实环境）。
- [ ] 真实环境验证的前置步骤：**人工/启动脚本预先打开**浏览器与 AI 页面（D11：
      本期不新增"启动进程"类动作）；目标未开时表现为 `TARGET_APP_NOT_FOUND`。

### M6 中不包含（明确排除）

- [ ] 聊天入口通道选型与接入（ADR-011：本期先用本地/模拟入口驱动闭环）。
- [ ] 微信 4.1.15.13 的自动化（需跨进程读写内存，超出安全边界）。

## 当前限制

- **决策层已有跨平台基础切片，真实环境侧尚未验证**（方案 B，ADR-010）：已完成可跨平台
  验证的观察受限表示、LLM 提议适配器（默认失败关闭）、五重校验链、决策循环 `AgentDecisionLoop`、
  三重预算、决策轨迹实体，以及把该循环接入购物任务主路径的**可切换接缝**
  （`ProductSearchWorkflow` 可选 `decisionStrategy`+`decisionDrivers`，默认关闭、仍走经典站点适配路径），
  见 `changelog/2026-10-23-m6-decision-foundation.md`，以 Fake LLM 与注入式 `observe/execute/verify`
  通过模拟断言。但**真实环境侧**（Python 执行器、`DESKTOP_INSPECT_TREE` 接入、真实模型质量、
  站点成功率、管理台轨迹）仍待后续任务；在真实闭环跑通前，系统尚**不具备**"AI 在真实桌面自主决定
  点哪里"的能力；本文任何"AI 问答"字样均指"操作 AI 问答网页"，不代表 AI 已参与真实决策循环。
- **观察层已能采集，但未接入决策驱动**：`DESKTOP_INSPECT_TREE` 的 Python 执行器已实现并
  通过跨平台测试，`uia_inspection.py` 仍是离线取证工具（与决策观察接口相互独立）。
  但**真实 Windows 采集、真实站点节点规模、超时行为均未验证**，且尚无视觉兜底实现，
  也还没有真实的 `observe/execute/verify` 驱动把观察喂给决策循环。
- **窗口激活后的编辑焦点行为未在业务应用上校准**：2026-10-10 的急停"空抬"修复只消除了
  未按下修饰键的抬起注入，并未改变"激活窗口后由系统决定编辑控件焦点"这一前提。该结论
  是在商店版记事本上取得的；**其它 WinUI/XAML 应用是否在窗口激活后保留编辑焦点尚未
  验证**，也未在任何真实业务应用上校准（见 `changelog/2026-10-10-fix-unmatched-key-release.md`
  的风险节）。
- 目标 Windows 环境已提供记事本基础操作（2026-10-04 首次 20 轮 20/20；2026-10-09 修复
  急停焦点缺陷后再次 20 轮 20/20）、鼠标动作（2026-10-04，20 轮 19/20，唯一失败为前台
  复核 fail-closed）与微信发送 + 读回（2026-11-17，20 轮 20/20，文件传输助手）的验证记录；
  尚无微信**接收**、AI 页面与购物站点的验证记录；鼠标也仅有这一次 20 轮，缺第二次重复。
- 微信、目标 AI 页面和购物站点尚未冻结具体版本或对象。微信早期结论（4.1.15.13 冷启动
  只暴露 Qt 无障碍空壳、热激活与读库均需读写进程内存）已被 2026-11-17 的微信 4.x
  发送 + 读回证据部分更新：该环境控件树可用，但版本可复现性与接收侧仍未验证。
  ADR-011 仍禁止跨进程读写内存的路线；是否把微信 4.x 定为演示通道需按新证据复核。
- 当前 Python Desktop Agent 已实现默认关闭的 Windows 基础执行器，并已通过记事本 20/20
  与微信发送 20/20 实机验证；微信接收侧尚未校准，因此仍不声明完整微信收发可用。
- C# Desktop Agent 已随 ADR-009 移除：不再保留为参考实现或回退基线；Windows 桌面自动化
  唯一实现方向为 Python 3.11 + pywinauto（`apps/desktop-agent-python`）；日常
  `npm run check` 只依赖 Node.js 与 Python。
- 当前 AI、商品和聊天 Adapter 默认返回 `ADAPTER_NOT_CONFIGURED`；Fake 只用于
  自动化测试。
- 被策略拒绝的指令**目前不产生任务记录**：`REJECTED` 虽在 `TaskState`、数据库约束和
  统计域中已定义，但没有任何代码路径创建该状态的任务（`TaskType` 只有
  `AI_QUESTION`/`PRODUCT_SEARCH`）。因此策略拒绝只在聊天中回复提示，管理台看不到
  这条被拒记录；`docs/12` 原有"任务已拒绝"的预期画面已据此更正。补全该能力需要新增
  任务类型与迁移，属独立任务。
- 用户手册与演示脚本原示例 `#助手 <问题>`（不含 `问AI：`）与解析器不一致：解析器要求
  `问AI：`/`问AI` 前缀，`#助手 解释一下什么是零信任网络` 会被判为
  `COMMAND_UNSUPPORTED`。本次已把 `docs/10`、`docs/12` 的示例改为可用格式；是否放宽
  解析器接受任意前缀文本作为提问，属待定的产品决策。
- 当前 Operator Web 三视图（任务/节点/统计）和急停、恢复、筛选已可用，但只在
  Fake/夹具数据下验证，不代表真实运行结果。
- SQLite、Agent 通道和任务工作流已集成，但除记事本基础操作外，没有真实 Windows
  业务窗口、AI 页面或购物站点执行证据。
- C# 链路已随 ADR-009 移除，不再需要 .NET 10 SDK；日常 `npm run check` 仅依赖 Node.js 与
  Python，本机无需安装 .NET SDK。

## 维护要求

1. 每次实现、删除、验证或改变上述能力时，在同一任务中更新本文。
2. 只有代码和对应范围的验证均完成后，才能标记为“已完成”。
3. Fake、fixture 或模拟 Agent 的结果必须标明“模拟验证”，不能替代真实 Windows
   或真实站点验证。
4. 未执行的测试保持“未验证”，不得根据代码存在推断为通过。
5. 更新“最后更新”日期，并确保本文与实际代码、测试结果及 changelog 一致。
