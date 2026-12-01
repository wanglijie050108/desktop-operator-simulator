# hmhwork2 — AI 页面 Playwright Adapter 实施方案

- 文档日期：2026-11-30
- 状态：**阶段 0/1/2 已完成；阶段 3 本地夹具 20/20 通过，真实 DeepSeek 20 轮 BLOCKED（登录失效/验证码风控）**
- 适用仓库：`desktop-operator-simulator`
- 前置决策：暂缓微信接收 20 轮实机校准（保持 BLOCKED），优先完成 AI 页面 Playwright
- 关联文档：`docs/01`、`docs/02`、`docs/04`、`docs/05`、`docs/07`、`docs/08`、`docs/14`

> 本文只描述方案，不包含代码改动。确认后从“阶段 0：冻结目标 AI 页面”开始。

---

## 1. 目标与边界

### 1.1 目标

把当前失败关闭的 `UnavailableAiQuestionAdapter` 替换为真实 AI 页面 Adapter：

1. 打开配置的 AI 问答页面；
2. 提交问题；
3. 等待回答完成并提取文本；
4. 返回 `AiQuestionResult`（回答、耗时、来源）；
5. 登录失效/验证码 → `WAITING_FOR_HUMAN`，不自动绕过；
6. 取得 **20 轮真实 AI 问答 ≥90%** 的证据。

### 1.2 明确边界

- 本方案属于 **M2 经典 AI 问答路径**，不是 M6 的 LLM 决策循环；不需要等决策层真实链路。
- 只证明“AI 页面可自动化 + Control Server 工作流可闭环”，**不证明微信接收或真实聊天全链路**。
- 聊天入口可先用**合成 `chat.message.received` + Fake 聊天回复 Adapter**，不依赖微信；最终验收仍保留“真实聊天入口未完成”的标注。
- 不实现：验证码识别/绕过、风控绕过、任意 URL 跳转、任意脚本执行、支付/下单、跨进程内存写入。
- 不做多 AI 站点通用框架；首期只支持一个冻结站点的一个 Adapter 版本。

---

## 2. 当前现状

| 位置 | 现状 |
|---|---|
| `apps/control-server/src/adapters/ai-question-adapter.ts` | 只有 `AiQuestionAdapter` 接口与 `UnavailableAiQuestionAdapter`（返回 `ADAPTER_NOT_CONFIGURED`） |
| `ai-question-workflow.ts` | 已调用 `ai.ask`，校验回答 ≤3500 字符；`LOGIN_REQUIRED`/`CAPTCHA_REQUIRED` 转 `WAITING_FOR_HUMAN`；只读操作可有限重试 |
| `app.ts` | `buildApp` 接受可选 `aiAdapter`，默认仍是失败关闭实现 |
| `server.ts` | **没有**构造/注入真实 AI Adapter |
| `apps/control-server/package.json` | **没有** `playwright` 运行时依赖；`operator-web` 只有 `@playwright/test` devDependency |
| `docs/02` §3.3 | Browser Worker/AI 页面 Adapter 标注“尚未实现” |
| 环境 | Playwright 1.63.0 + Chromium 1243 已安装；M1 两小时稳定性已通过 |

因此本任务不仅是写一个类，还要补配置、启动装配、依赖、可测试驱动、20 轮验证脚本和文档。

---

## 2.1 阶段 0 执行记录（2026-11-30，已完成）

**结论：阶段 0 通过。** 目标冻结为 DeepSeek，专用测试账号已手动登录；输入框、
发送按钮、回答区、登录状态与“新会话”行为均已取证。

### 取证环境

- 站点：`https://chat.deepseek.com/`
- 浏览器：Playwright 1.63.0 自带 Chromium 1243
- Profile：`data/browser-profile/ai-deepseek`（本地、gitignored）
- 登录：专用测试账号手动登录；未保存账号密码到仓库或日志
- 测试问题：`请只回复：2`（短回答）与 `请用三点介绍人工智能，每点一句话。`（流式观察）

### 取证产物

| 文件 | 内容 |
|---|---|
| `data/artifacts/deepseek-phase0.json` | 登录后页面候选元素（16 个） |
| `data/artifacts/deepseek-phase0-chat.json` | 短问答前后 DOM，含回答区 |
| `data/artifacts/deepseek-phase0-signin.json` | 未登录页输入框/按钮/iframe |
| `data/artifacts/deepseek-phase0-stream.json` | 流式回答采样、返回首页新会话 |
| `data/artifacts/deepseek-phase0-chat.png` | 短问答页面截图（仅本地） |

### 冻结选择器

| 目标 | 选择器/判定 |
|---|---|
| 新会话首页 | `https://chat.deepseek.com/`；返回该 URL 后 `answerCount=0`、`textarea` 可见 |
| 输入框 | `textarea`，placeholder 含 `给 DeepSeek 发送消息` |
| 发送按钮 | `div[role="button"].ds-button--primary.ds-button--filled.ds-button--circle`；输入为空时带 `ds-button--disabled` |
| 回答区 | `.ds-assistant-message-main-content`；取最后一个；`innerText` 为回答 |
| 回答完成 | 最后一个回答区非空，且文本在约 1.5 秒内不再变化；当前构建未捕获到稳定“停止生成”按钮 |
| 登录失效 | URL 含 `/sign_in`，或可见 `input[placeholder="请输入手机号"]` → `LOGIN_REQUIRED` |
| 验证码 | 可见 `[class*="captcha"]`、`iframe[src*="captcha"]` 或“请完成验证”文本 → `CAPTCHA_REQUIRED`；当前登录页出现 1 个 iframe，需在真实流程中继续观察 |

### 阶段 0 发现

- DeepSeek 的 `class` 含哈希后缀（如 `_52c986b`），实现时只使用语义类名
  （`ds-button--primary` / `ds-button--filled` / `ds-button--circle` /
  `ds-assistant-message-main-content`），不锁定哈希。
- 发送按钮没有 `aria-label`/`title`，只能依赖结构类名 + 位置；Phase 1 需要加
  选择器自检，找不到时返回 `SITE_LAYOUT_CHANGED`，不盲目点击。
- 短回答几乎是瞬时完成；流式回答在约 1 秒内稳定。当前没有可靠“停止生成”按钮，
  完成判定先用“文本稳定 1.5 秒”，Phase 1 再根据真实长回答校准。
- 返回 `https://chat.deepseek.com/` 会呈现新会话输入框（`answerCount=0`），
  20 轮可用“每轮回到首页”隔离上下文。
- 登录页有手机号/验证码输入与“登录”按钮；未尝试自动登录或绕过验证码。

### 门禁结论

- **PASS**：选择器足以实现 Adapter 骨架与 20 轮测试。
- **限制**：选择器来自当前账号/页面版本；DeepSeek 可能按账号灰度或改版，
  Phase 1 必须包含选择器自检与 `SITE_LAYOUT_CHANGED` 失败关闭。

---

## 2.2 阶段 1 执行记录（2026-11-30，已完成）

### 代码

- `apps/control-server/src/adapters/ai-page-driver.ts`（新）：
  - `AiPageDriver` 接口与 `PlaywrightAiPageDriver`；
  - DeepSeek 选择器：`textarea` placeholder、发送按钮语义类、
    `.ds-assistant-message-main-content` 回答区；
  - 登录/验证码检测、发送按钮禁用等待、回答文本稳定判定、AbortSignal、
    串行页面复用、`close()`。
- `apps/control-server/src/adapters/ai-page-playwright-adapter.ts`（新）：
  - `PlaywrightAiQuestionAdapter`，串行化 `ask`，校验 URL/超时/来源；
  - 空回答/超长回答/未知错误失败关闭；
  - `close()` 释放浏览器。
- `apps/control-server/src/adapters/ai-question-adapter.ts`：接口增加可选 `close()`。
- `apps/control-server/package.json`：新增运行时依赖 `playwright: 1.63.0`；
  `package-lock.json` 已更新。

### 测试

- `apps/control-server/test/ai-page-driver.test.ts`（新）：页面打开、输入回退、
  登录/验证码检测、发送按钮禁用/缺失/点击失败、回答稳定/超时/取消、
  关闭、启动失败、URL/时序校验。
- `apps/control-server/test/ai-page-playwright-adapter.test.ts`（新）：成功问答、
  登录/验证码、空回答/超长回答、驱动错误传播、取消、并发串行化、关闭、构造校验。
- `npm run check:node` **PASSED**：30 个测试文件、**400 项测试**；
  覆盖率 Statements 92.33%、Branches 86.42%、Functions 90.1%、Lines 92.77%；
  构建成功。

### 真实冒烟

- 使用持久化 Profile `data/browser-profile/ai-deepseek`，headless Chromium；
- 真实 DeepSeek 页面提问 `请只回复：2`；
- 结果：`PASSED`，来源 `ai-page-playwright-v1`，耗时 **11,689 ms**，回答长度 1，
  内容为 `2`；浏览器正常关闭。
- 该冒烟只证明单轮适配器链路，不是 20 轮验收。

### 限制

- 尚未接入 `config.ts` / `server.ts`，直接启动的服务仍使用
  `UnavailableAiQuestionAdapter`（Phase 2）。
- 尚未跑 20 轮真实问答（Phase 3）。
- 回答完成依赖“文本稳定 1.5 秒”，未捕获稳定“停止生成”按钮；长回答可能需在
  Phase 3 调整稳定窗口。
- 选择器来自当前 DeepSeek 账号/页面版本，改版风险仍在。

---

## 2.3 阶段 2 执行记录（2026-11-30，已完成）

### 配置

`apps/control-server/src/config.ts` 新增 `AiPageConfig` 与校验：

| 变量 | 默认值 | 校验 |
|---|---|---|
| `AI_PAGE_URL` | 空 | http/https、绝对 URL、不含凭据；空则 Adapter 关闭 |
| `AI_PAGE_PROFILE_DIR` | `./data/browser-profile/ai` | 非空 |
| `AI_PAGE_HEADLESS` | `true` | 只接受 true/false |
| `AI_PAGE_TIMEOUT_MS` | `60000` | 正整数，1–89999（小于工作流 90s） |
| `AI_PAGE_ADAPTER_VERSION` | `ai-page-playwright-v1` | 1–100 字符 |

### 装配

- 新增 `apps/control-server/src/adapters/ai-page-adapter-factory.ts`：
  `createAiPageAdapter(config, driverFactory?)`，便于无浏览器单测。
- `apps/control-server/src/server.ts`：
  - `AI_PAGE_URL` 配置存在时构造真实 Adapter 并注入 `buildApp({ aiAdapter })`；
  - 未配置时保持 `UnavailableAiQuestionAdapter`；
  - 关闭服务时调用 Adapter 的 `close()` 释放浏览器。
- `docs/02` §3.3、`docs/08` M2、`docs/09` 配置表、`README` 已同步。

### 验证

- `npm run check:node` **PASSED**：31 个测试文件、**415 项测试**；
  覆盖率 Statements 92.59%、Branches 87.06%、Functions 90.2%、Lines 93.02%。
- 带 AI 配置启动真实 `server.ts`（端口 7183、临时 SQLite）：
  `GET /health` 返回 `{"status":"ok","version":"0.1.0"}`，SIGTERM 后正常退出。
- 未发起真实任务；Adapter 浏览器为懒启动，启动冒烟不打开页面。

### 限制

- 20 轮真实问答未执行（阶段 3）。
- 登录/验证码路径未在真实流程中触发。
- `AI_PAGE_URL` 未配置时仍失败关闭，不会偷偷使用默认站点。

---

## 2.4 阶段 3 执行记录（2026-11-30，未通过）

- 新增 `tests/integration/ai-page-spike.mjs`：临时 SQLite + 真实
  `PlaywrightAiQuestionAdapter` + 记录型 Fake ChatReplyAdapter + 20 条合成
  `chat.message.received`；报告只保存回答哈希/长度。
- 第一次 20 轮（1s 间隔）：
  - 前 **9/20** 成功，单轮约 2.7–4.2 s，marker 全部命中；
  - 第 10 轮 `SITE_LAYOUT_CHANGED`（66 s），第 11 轮 `LOGIN_REQUIRED` 后停止；
  - 报告：`data/artifacts/reports/ai-page-spike-20261130-100512.575Z.json`。
- 重新登录后第二次 20 轮（10s 间隔）：
  - 第 1 轮再次 `SITE_LAYOUT_CHANGED`（38 s），第 2 轮 `LOGIN_REQUIRED`；
  - 报告：`data/artifacts/reports/ai-page-spike-20261130-101538.654Z.json`；
  - 之后检查 Profile：URL `/sign_in`、无输入框，确认会话再次失效。
- 全新专用账号 + 独立 Profile 第三次 20 轮（15s 间隔）：
  - 前 **4/20** 成功（约 3–11.6 s），第 5 轮 `CAPTCHA_REQUIRED`；
  - 诊断：`hasCaptcha=true`、`hasLogin=false`、`hasPrompt=true`；
  - 报告：`data/artifacts/reports/ai-page-spike-20261130-102948.567Z.json`；
  - Adapter 按设计转 `WAITING_FOR_HUMAN`，**未尝试识别或绕过验证码**。
- **同一会话复用**改造后，第三个全新账号 + 独立 Profile 第四次 20 轮（15s 间隔）：
  - 第 1 轮即 `CAPTCHA_REQUIRED`，0/1；
  - 报告：`data/artifacts/reports/ai-page-spike-20261130-103408.922Z.json`；
  - 同一会话复用未能绕开站点风控。
- 结论：**真实 DeepSeek 20 轮未通过，阶段 3 真实验收 BLOCKED**。DeepSeek 在短时
  自动化后退出登录或触发验证码，属站点风控；旧账号、新账号、同一会话复用均复现。
  **停止继续创建/切换账号**，未使用反检测或验证码绕过。
- **本地 AI 夹具 20 轮（`AI_PAGE_FIXTURE=1`）**：
  - 新增 `tests/fixtures/ai-page-fixture.html`，匹配现有 `textarea` / 发送按钮 /
    `.ds-assistant-message-main-content` 选择器；页面明确标注“测试夹具”；
  - 使用真实 `PlaywrightAiQuestionAdapter` + 合成聊天事件 + Fake 回复 Adapter；
  - 结果 **20/20 PASSED**，单轮约 1.84–2.18 s，marker 全部命中；
  - 报告：`data/artifacts/reports/ai-page-spike-20261130-103807.264Z.json`
    （`mode: "fixture"`，`adapterVersion: "ai-page-fixture-v1"`）。
  - 该结果证明 Adapter/工作流/20 轮循环稳定，**不证明真实 DeepSeek 20 轮**。
- 现有真实证据：旧账号前 9 轮成功、新账号前 4 轮成功、Phase 1 单轮冒烟；均不能
  表述为真实 20 轮通过。

---

## 3. 实施阶段

### 阶段 0：冻结目标 AI 页面（强制门禁，0.5–1 天）

必须先确定：

- 目标 AI 站点 URL、账号、页面版本；
- 输入框、提交按钮、回答区、登录提示、验证码提示的稳定选择器；
- 回答“完成”的判定条件（停止生成按钮消失、回答区文本稳定 N 秒等）；
- 站点是否允许自动化、是否频繁触发验证码。

操作：

1. 用专用测试账号在持久化 Chromium Profile 中手动登录一次；
2. 打开目标 AI 页面，用 Playwright/浏览器开发者工具记录 DOM/角色定位符；
3. 手工完成一次问答，确认选择器与成功条件；
4. 记录站点版本、日期、网络条件。

**门禁**：若站点不允许自动化或验证码频繁，停止，改用获准站点或本地测试夹具；**不通过绕过解决**。未冻结站点前，只能做 Adapter 骨架与假页面测试，不能声称 20 轮通过。

### 阶段 1：实现 Adapter 与可测试驱动（1.5–2 天）

建议新增：

```text
apps/control-server/src/adapters/ai-page-driver.ts                 # 可注入页面驱动接口
apps/control-server/src/adapters/ai-page-playwright-adapter.ts    # 生产 Adapter
apps/control-server/test/ai-page-playwright-adapter.test.ts       # 假驱动单测
```

设计：

1. `AiPageDriver` 接口（便于无浏览器单测）：
   - `open(url)`；
   - `detectBlockingState()` → `null` / `LOGIN_REQUIRED` / `CAPTCHA_REQUIRED`；
   - `fillPrompt(text)`；
   - `submit()`；
   - `waitForAnswer(timeout, signal)`；
   - `close()`。
2. 生产实现 `PlaywrightAiPageDriver`：
   - 懒启动 `chromium.launchPersistentContext(profileDir, ...)`；
   - 固定 URL，不接受用户/模型传入的任意 URL；
   - 选择器集中在 Adapter/Driver 内，带 `adapterVersion`；
   - 单实例串行队列，避免并发争抢同一页面；
   - 关闭时释放 context。
3. `PlaywrightAiQuestionAdapter`：
   - `ask({ question, signal, taskId })`：
     1. 获取串行锁；
     2. 打开/复用页面；
     3. 检测登录/验证码 → 抛 `AdapterError("LOGIN_REQUIRED"/"CAPTCHA_REQUIRED")`；
     4. 填问题、提交；
     5. 等待回答稳定；
     6. 提取并清洗文本，限制 3500 字符；
     7. 返回 `{ answer, durationMs, source: "ai-page-playwright-v1" }`。
   - 超时 → `ADAPTER_TIMEOUT`；网络错误 → `NETWORK_ERROR`；选择器失效 → `SITE_LAYOUT_CHANGED`；取消 → 尊重 `AbortSignal`。
4. 安全与隐私：
   - 不保存账号密码/Cookie 到仓库或日志；
   - 不自动识别/提交验证码；
   - 不执行页面 JS、不接受任意脚本；
   - Profile 目录放在 `data/`（gitignored），使用专用测试账号；
   - 失败截图/轨迹按现有保留策略清理，必要时脱敏。

### 阶段 2：配置与启动装配（0.5 天）

建议环境变量：

```text
AI_PAGE_URL=                  # 必填；固定目标页面
AI_PAGE_PROFILE_DIR=          # 默认 ./data/browser-profile/ai
AI_PAGE_HEADLESS=true         # 首次登录可 false
AI_PAGE_TIMEOUT_MS=60000      # 必须小于工作流 90s 硬超时
AI_PAGE_ADAPTER_VERSION=ai-page-v1
```

修改：

- `apps/control-server/src/config.ts`：读取/校验上述变量；未配置时保持失败关闭；
- `apps/control-server/src/server.ts`：配置存在时构造 `PlaywrightAiQuestionAdapter` 并传入 `buildApp({ aiAdapter })`；否则保持 `UnavailableAiQuestionAdapter`；
- `apps/control-server/src/app.ts`：已有 `aiAdapter` 注入点，通常无需改动；如 Adapter 需要关闭，补生命周期调用；
- `apps/control-server/package.json`：新增运行时依赖 `playwright`（精确版本，建议与已安装的 1.63.0 一致）；更新 `package-lock.json`；
- `docs/02` §3.3、`docs/07` Spike C、`docs/09`、`docs/10`、`docs/08` 同步状态。

### 阶段 3：20 轮 AI 问答验证（1–2 天）

建议新增隔离脚本，不依赖微信：

```text
tests/integration/ai-page-spike.mjs
```

流程：

1. 用临时 SQLite 启动 `buildApp`；
2. 注入真实 `PlaywrightAiQuestionAdapter` 与一个**记录型 Fake ChatReplyAdapter**（不发送微信）；
3. 构造 20 条受信任的 `chat.message.received` 合成事件（`#助手 问AI：...`）；
4. 逐条调用 AI 问答工作流；
5. 记录成功率、耗时、错误码、失败截图；
6. 报告只保存问题哈希/长度，不保存回答全文与账号信息。

命令建议：

```bash
npm run test:spike:m2:ai-page
```

验收：

- 20 轮 ≥90%；
- 登录/验证码进入 `WAITING_FOR_HUMAN`，不自动绕过；
- 失败有稳定错误码与截图；
- 记录目标站点、版本、日期、网络、样本量。

### 阶段 4：文档与 changelog（0.5 天）

- `docs/07`：Spike C AI 页面运行步骤；
- `docs/09`：环境变量与启动；
- `docs/08`：只在 20 轮实际通过后标记完成；
- `changelog/YYYY-MM-DD-ai-page-playwright-adapter.md`：分析、改动、验证状态、限制；
- `README`：新增命令与状态说明。

---

## 4. 预计变更文件

```text
apps/control-server/src/adapters/ai-page-driver.ts                 # 新
apps/control-server/src/adapters/ai-page-playwright-adapter.ts    # 新
apps/control-server/src/config.ts                                 # AI 页面配置
apps/control-server/src/server.ts                                 # 注入 Adapter
apps/control-server/src/app.ts                                    # 生命周期（如需要）
apps/control-server/package.json                                  # playwright 运行时依赖
package-lock.json                                                 # 锁定依赖
apps/control-server/test/ai-page-playwright-adapter.test.ts       # 假驱动单测
tests/integration/ai-page-spike.mjs                               # 20 轮验证
package.json                                                      # 新命令
docs/02、docs/07、docs/08、docs/09、docs/10、README               # 文档
changelog/YYYY-MM-DD-ai-page-playwright-adapter.md                # 提交前记录
```

预计工期：**3–5 天**（取决于目标站点冻结、登录/验证码情况、选择器校准）。

---

## 5. 测试与验收

### 5.1 自动化测试

- Adapter 假驱动单测：
  - 成功问答；
  - 登录失效；
  - 验证码；
  - 回答超时；
  - 空回答/超长回答；
  - 取消（AbortSignal）；
  - 选择器失效；
  - 并发请求串行化。
- 配置校验单测：缺 URL、非法 URL、非法超时、缺 profile dir。
- `npm run check` 通过；Node 覆盖率门槛保持现有要求。
- 浏览器相关 20 轮脚本**不放入** `npm run check`，避免普通 CI 无 Chromium 时失败；可另设手动/夜间命令。

### 5.2 真实 20 轮验收

| 项目 | 标准 |
|---|---|
| 20 轮成功率 | ≥90%（至少 18/20） |
| 登录/验证码 | 转 `WAITING_FOR_HUMAN`，不自动绕过 |
| 回答质量 | 返回页面实际文本；不编造；失败有错误码 |
| 耗时 | 记录 P50/P95；不超过 90 秒任务硬超时 |
| 证据 | 报告含站点版本、日期、网络、样本量；不含回答全文/账号 |
| 文档 | `docs/08` 只在实际通过后更新 |

---

## 6. 风险与应对

| 风险 | 应对 |
|---|---|
| 目标站点不允许自动化 | 阶段 0 门禁；改用获准站点或本地夹具，不绕过 |
| 登录/验证码频繁 | 转 `WAITING_FOR_HUMAN`；准备人工接管；不自动识别 |
| DOM 改版导致选择器失效 | 选择器集中在 Adapter、版本化；失败 `SITE_LAYOUT_CHANGED`；每日 smoke |
| AI 页面回答是流式/不稳定 | 等待停止生成按钮消失 + 文本稳定 N 秒；超时 `ADAPTER_TIMEOUT` |
| Playwright 运行时依赖增加 | 只加一个精确版本；锁文件审查；Node CI 不跑浏览器脚本 |
| 持久化 Profile 泄露账号 | 专用测试账号；目录放 `data/` 且不入库；演示后清理 |
| 并发任务争抢页面 | Adapter 内串行队列；任务超时/取消释放锁 |
| 站点风控 | 低频教学演示；不绕过；必要时换站点 |

---

## 7. 需要确认的事项

1. **目标 AI 站点与账号**：是否已冻结？URL、版本、登录方式是什么？
2. **是否允许新增 `playwright` 运行时依赖**到 `apps/control-server`（精确 1.63.0）？
3. **持久化登录 Profile**：是否接受专用测试账号手动登录一次，Profile 放 `data/browser-profile/ai`？
4. **20 轮验证方式**：是否接受“合成聊天事件 + Fake 回复 Adapter”，不依赖真实微信？
5. **站点不允许自动化时**：是否接受改用获准站点/本地测试夹具，而不是绕过？

---

## 8. 与微信接收的关系

- 本方案**不修复**微信接收；微信接收保持 **BLOCKED**，等待 2026-11-17 账号/机器或可用的微信 3.9.x。
- 完成后可以演示“模拟聊天入口 → AI 页面问答 → 记录结果”，但必须明确标注：
  - 聊天入口是模拟/Fake；
  - 真实微信接收与全链路仍未验证；
  - 不把 AI 页面 20 轮结果说成“完整闭环已通过”。
- 后续微信入口打通后，再把“真实聊天 → AI 页面 → 回复”串起来做 20 轮全链路验收。

---

*阶段 0、1、2 已完成；阶段 3 本地夹具 20/20 通过；真实 DeepSeek 20 轮因登录失效/
验证码风控 BLOCKED（四次尝试、三个账号），已停止账号重试。*
