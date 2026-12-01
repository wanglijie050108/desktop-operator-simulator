# AI 页面 Playwright Adapter 阶段 1：驱动、适配器与单测

## 元信息

- 日期：2026-11-30
- 状态：阶段 1/2 完成；阶段 3 本地夹具 20/20 通过；真实 DeepSeek 20 轮 **BLOCKED**
- 环境：Windows 11 build 26200；Node 24.18；Playwright 1.63.0；DeepSeek 专用测试账号

## 目标

- 按 `docs/records/2026-11-30-hmhwork2-ai-page.md` 阶段 1，实现可注入的 AI 页面驱动与真实 Playwright Adapter。
- 用假驱动覆盖成功、登录/验证码、超时、取消、布局变化与并发串行化。
- 用真实 DeepSeek 页面做一次单轮冒烟，确认选择器可用。

## 上下文与证据

- 阶段 0 已冻结目标：`https://chat.deepseek.com/`，专用测试账号手动登录。
- 取证选择器：
  - 输入：`textarea`，placeholder 含 `给 DeepSeek 发送消息`；
  - 发送：`div[role="button"].ds-button--primary.ds-button--filled.ds-button--circle`；
  - 回答：`.ds-assistant-message-main-content`；
  - 登录：URL 含 `/sign_in` 或手机号输入框；
  - 验证码：`[class*="captcha"]` / iframe / “请完成验证”文本。
- 阶段 0 证据：`data/artifacts/deepseek-phase0*.json`（本地、gitignored）。

## 分析与决策

- 浏览器机制放在 `AiPageDriver` 后，Adapter 只负责打开页面、检测阻塞、提交、
  等待稳定回答；这样可在无浏览器环境用假驱动单测。
- 只使用语义类名，不锁定 DeepSeek 的哈希 class；找不到控件即
  `SITE_LAYOUT_CHANGED`，不盲点。
- 回答完成暂用“文本稳定 1.5 秒”；当前构建未捕获稳定“停止生成”按钮，长回答
  可能需在阶段 3 调整稳定窗口。
- 每个 `ask` 先回到配置的首页 URL，隔离上下文；Adapter 内串行化，避免同一页面
  并发提交。
- 新增 `playwright@1.63.0` 运行时依赖；`package-lock.json` 保持 npmjs 解析地址。

## 文件变更

- `apps/control-server/src/adapters/ai-page-driver.ts`（新）：驱动接口与
  `PlaywrightAiPageDriver`。
- `apps/control-server/src/adapters/ai-page-playwright-adapter.ts`（新）：
  `PlaywrightAiQuestionAdapter`。
- `apps/control-server/src/adapters/ai-page-adapter-factory.ts`（新）：配置到
  Adapter 的工厂，驱动可注入。
- `apps/control-server/src/config.ts`：`AI_PAGE_URL` / `AI_PAGE_PROFILE_DIR` /
  `AI_PAGE_HEADLESS` / `AI_PAGE_TIMEOUT_MS` / `AI_PAGE_ADAPTER_VERSION` 校验。
- `apps/control-server/src/server.ts`：配置存在时注入真实 Adapter；关闭时释放浏览器。
- `apps/control-server/src/adapters/ai-question-adapter.ts`：接口增加可选 `close()`。
- `apps/control-server/test/ai-page-driver.test.ts`（新）：驱动假页面单测。
- `apps/control-server/test/ai-page-playwright-adapter.test.ts`（新）：Adapter 假驱动单测。
- `apps/control-server/test/ai-page-adapter-factory.test.ts`（新）：工厂单测。
- `apps/control-server/test/config.test.ts`：AI 页面配置校验测试。
- `apps/control-server/package.json`、`package-lock.json`：Playwright 运行时依赖。
- `docs/02`、`docs/08`、`docs/09`、`README`：架构状态、配置与能力同步。
- `docs/records/2026-11-30-hmhwork2-ai-page.md`：阶段 0/1/2 执行记录。

## 验证

| 命令或检查 | 状态 | 结果 |
|---|---|---|
| `npm run check:node` | PASSED | 31 个测试文件、415 项测试；覆盖率 92.59% / 87.06% / 90.2% / 93.02%；构建成功 |
| 真实 DeepSeek 单轮冒烟 | PASSED | 提问 `请只回复：2`；回答 `2`；耗时 11,689 ms；来源 `ai-page-playwright-v1` |
| 带 AI 配置的 `server.ts` 启动 | PASSED | `/health` 200；临时 SQLite；SIGTERM 正常退出 |
| 20 轮真实问答（第一次） | FAILED | 前 9/20 成功；第 10 轮 `SITE_LAYOUT_CHANGED`（66s），第 11 轮 `LOGIN_REQUIRED` 停止；报告 `ai-page-spike-20261130-100512.575Z.json` |
| 20 轮真实问答（重新登录后） | FAILED / BLOCKED | 第 1 轮 `SITE_LAYOUT_CHANGED`（38s），第 2 轮 `LOGIN_REQUIRED`；报告 `ai-page-spike-20261130-101538.654Z.json` |
| 20 轮真实问答（新账号+新 Profile） | FAILED / BLOCKED | 前 4/5 成功，第 5 轮 `CAPTCHA_REQUIRED`；诊断 `hasCaptcha=true`；报告 `ai-page-spike-20261130-102948.567Z.json` |
| 20 轮（第三账号 + 同一会话复用） | FAILED / BLOCKED | 第 1 轮即 `CAPTCHA_REQUIRED`（0/1）；报告 `ai-page-spike-20261130-103408.922Z.json` |
| 登录/验证码真实路径 | PASSED（失败关闭） | 会话失效/验证码时 Adapter 返回 `LOGIN_REQUIRED`/`CAPTCHA_REQUIRED`，任务转 `WAITING_FOR_HUMAN`，未绕过 |
| 20 轮本地 AI 夹具 | PASSED（**夹具验证**） | `AI_PAGE_FIXTURE=1`；20/20，单轮 1.84–2.18 s，marker 全命中；报告 `ai-page-spike-20261130-103807.264Z.json`，`mode: "fixture"`；不代表真实站点 |

## 风险与限制

- 20 轮未通过：DeepSeek 在短时自动化后把 Web 会话踢回登录页或触发验证码；旧账号、
  新账号、10s/15s 间隔、同一会话复用均复现（第三次新账号第 1 轮即验证码）。这是
  站点会话/风控行为，未尝试绕过，也未把 9/20 或 4/5 表述为通过。
- 回答完成依赖文本稳定 1.5 秒，长回答/暂停可能误判；失败轮次耗时 38–66 秒。
- 本地夹具 20/20 只验证 Adapter/工作流/循环稳定性，不能替代真实站点；真实 DeepSeek
  20 轮仍 BLOCKED，需换获准站点或接受单轮/短时真实证据。不再反复创建/切换账号。
- 未设置 `AI_PAGE_URL` 时服务仍使用 `UnavailableAiQuestionAdapter`，失败关闭；
  不会偷偷启用浏览器。
- Profile 保存在 `data/browser-profile/ai-deepseek`（gitignored），含登录会话；
  不得提交或复制到其它机器。

## 最终结果

- AI 页面驱动、Adapter、配置、启动装配、假驱动单测与真实单轮/短时多轮冒烟完成。
- 本地夹具 20/20 通过，证明 Adapter/工作流/20 轮循环稳定；真实 DeepSeek 20 轮
  仍 BLOCKED（登录失效/验证码风控）。不得把夹具结果表述为真实站点 20 轮通过。
- 下一步：换获准的真实 AI 站点，或接受单轮/短时真实证据 + 夹具 20 轮；不再反复
  创建/切换账号。
