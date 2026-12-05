# AI 工作记录规范

`changelog/` 用于持久化 AI 在本仓库中的分析、修改、调试、联调、测试和环境操作，
使更换机器或助手后仍能恢复关键上下文并复核结果。

## 目录结构

本目录只保留**当前提交周期**的记录：

- `README.md`：本规范与下列索引。
- 独立记录：一天一个文件，一条记录对应一个逻辑任务，按下方模板记录。
- 历史记录：不长期保留在工作区。更早的条目按“历史清理策略”移出工作区，需要时从
  git 历史取回。

当前记录：

- `2026-12-04-shopping-site-playwright-adapter.md`：落地 M3 确定性购物站点 Playwright 适配层（首期接入免登录低风控站点苏宁易购 `suning`）、`SHOPPING_*` 配置注入、离线夹具与跨进程视觉微信购物闭环；通过全仓库 `npm run check`（492 Node + 349 Python）、管理台 Playwright 12/12、离线夹具 20/20、跨进程视觉购物闭环集成及苏宁真站 20/20 查询验证（P95 4,257 ms，100 条候选结构 100/100 合法）。
- `2026-12-04-wechat-visual-closed-loop.md`：打通微信视觉收发完整闭环——新增 `OpenAiAiQuestionAdapter`（`AI_QUESTION_PROVIDER=llm`）、`ENABLE_DESKTOP_CHAT_REPLY`、微信纯文本去 Markdown 格式化、滚动增量防重放、视觉标题核验+坐标回复（`AGENT_WECHAT_SEND_MODE=visual|auto`）与 Win32 `SetForegroundWindow`/`AttachThreadInput` 前台激活回退；通过全仓库校验、跨进程闭环集成、真实微信 2/2 视觉收发（`reply_mode=visual`）与实时 `#助手 问AI` 闭环联调。
- `2026-12-04-wechat-visual-receive-live-20-of-20.md`：微信视觉接收实机适配与正式 **20/20** 验收通过——实现无固定比例的窗口分隔线自动检测（`detect_chat_layout`）、最小化/空矩形截图保护与 Win32 回退、Token Plan `hy4-flash` 超时/提示词加固，并在真实微信 4.x 单聊窗口取得预检 `auto_dividers`、2/2 试跑及 **20/20（100%）** 实机验收证据（`reply_mode=none`）。
- `2026-12-04-token-plan-api-integration.md`：核对腾讯云 Token Plan（`/plan/v3` + `hy4-flash`）、更新用户级 `NO_PROXY`、为 Control Server 增加 `.env` 自动加载与 `.env.example` 并完成真实 API 实时冒烟。
- `2026-12-04-visual-wechat-receive.md`：落地微信/聊天窗口截图 + 多模态视觉接收链路（Control Server 视觉提取端点、Python 帧差门控视觉源、只读预检与 20 轮 Spike、跨进程集成测试）并修复 ESLint 忽略 `data/`；真实窗口实测 NOT_EXECUTED。
- `2026-12-01-progress-report-consolidation.md`：把根目录四份报告/方案合并为 `docs/15-progress-report.md`，原文归档到 `docs/records/`；同步 `docs/08` 的 4.2.1.11 UIA 取证与测试数，补 README/changelog 索引。
- `2026-11-30-ai-page-playwright-adapter.md`：AI 页面 Playwright 驱动、Adapter、配置、启动装配与单测；真实单轮通过，真实 20 轮因登录/验证码 BLOCKED，本地夹具 20/20。
- `2026-11-30-m1-two-hour-stability.md`：M1 两小时持续连接稳定性通过（7,200,000 ms），不包含真实桌面 UI。
- `2026-11-29-wechat-receive-calibration.md`：微信接收严格解析、稳定指纹、发送会话 HMAC 校验与接收 Spike；真实 20 轮因无 UIA 提供程序 BLOCKED。
- `2026-11-29-policy-gap-and-docs-alignment.md`：补齐 `DESKTOP_INSPECT_TREE` Agent 策略白名单，统一过期文档表述。
- `2026-11-27-merge-wechat-branch.md`：以 `main` 为基合并 `feature/pywinauto1`，吸收微信收发 Spike 工具、发送焦点修复与 20/20 发送读回证据；解决 `docs/08` 冲突，修正 README 两处过期表述；全门复跑通过。
- `2026-11-27-fix-mypy-spike-stubs.md`：修复观察层新增 `window_wrapper` 后测试桩未跟进导致的 `mypy src tests` 红灯（16 项），恢复 `npm run check`；两个桩基类补断言版本，Node/Python 全门通过。
- `2026-11-02-decision-trace-persistence-and-replay.md`：决策轨迹落库（`(task_id, round)` 唯一、级联清理、脱敏可验证）与按轮回放（校验链不跳过、缺轮即停），详情端点响应扩展；跨平台模拟验证，真实环境轨迹未采集。
- `2026-11-02-verifier-and-loop-wiring.md`：落地确定性 verifier（VERIFY-01）与决策循环装配门控（默认关闭、缺项回落），drivers 改为按任务工厂；跨平台模拟验证，真实站点未校准。
- `2026-11-02-observation-prompt-boundary-and-drivers.md`：修正观察脱敏边界（模型看受限原文、落库看 HMAC token），并落地真实观察/执行驱动层；跨平台模拟验证，真实 Agent 链路未跑通。
- `2026-10-24-windows-mcp-observation-lessons.md`：评估 Windows-MCP 并落地其观察工程细节（`DESKTOP_INSPECT_TREE` 的 Python 执行器、单次 UIA 超时、进程排除、字符串卫生、列表页节点预算），跨平台模拟验证，未做真实采集。
- `2026-10-23-product-target-skill.md`：固化产品目标 Skill（远程购物指令→代理人咨询 AI→完成查询→返回最优），接入 `AGENTS.md` 强制阅读链。
- `2026-10-23-m6-decision-foundation.md`：M6 决策层基础切片（观察受限树 + LLM 提议适配器 + 五重校验链 + 轨迹 + 循环编排 + 三重预算），跨平台 Fake 验证，未接真实桌面/模型。
- `2026-10-10-plan-b-docs-alignment.md`：方案 A→B 转向：新增 ADR-010/011 与 `docs/14-plan-b-design.md`，解除三处硬约束，全仓文档对齐（含本次清理）。
- `2026-10-10-fix-unmatched-key-release.md`：修复急停释放注入未按下修饰键的"空抬"事件导致 Windows 11 记事本丢失编辑区焦点，Spike A 复验 20/20。
- `2026-10-09-remove-csharp-agent-chain.md`：移除 C# Desktop Agent 链路（ADR-009），仅保留 Python pywinauto。
- `2026-10-06-command-fallback-notice.md`：指令兜底回复（无法识别的带前缀指令不再静默丢弃）。
- `2026-10-05-wechat-uia-not-exposed.md`：微信 4.1.15.13 仅暴露 UIA 空壳的核对（结论已由 ADR-011 与 `docs/08` 承接）。

本次随 `feature/pywinauto1` 吸收的记录（2026-10-11 至 11-17，作者 Huuard，按时间倒序）：

- `2026-11-17-push-to-upstream.md`：推送到共享仓库并设置 upstream tracking，记录 GitHub DNS 绕行方式。
- `2026-11-17-m0-wechat-spike-passed.md`：微信发送与已发送消息读回 20/20 实机证据（接收侧未验证）。
- `2026-11-17-wechat-send-focus-fix.md`：修复发送路径焦点落到搜索框与未验证粘贴的问题（焦点校验、粘贴读回后才回车）。
- `2026-11-17-wechat-spike-runbook.md`：Spike B 实机运行步骤说明。
- `2026-11-17-wechat-test-account-risk.md`：公众号测试号适用性与个人微信号测试风险分析。
- `2026-11-17-midterm-progress-assessment.md`：中期进度评估与 11 月底交付建议。
- `2026-11-17-commit-wechat-spike-work.md`：整理并提交微信 Spike 相关改动。
- `2026-11-16-wechat-spike-tool.md`：微信收发 Spike 可重复执行工具与失败关闭校验。
- `2026-11-16-weixin-process-default.md`：微信 4.x 进程名默认值改为 `Weixin.exe`。
- `2026-11-16-next-build-recommendation.md`：下一步构建建议（微信实机校准优先，Playwright 并行）。
- `2026-11-12-teacher-briefing-answers.md`：回复导师三问（方向一致性、服务器部署、Token 用法）。
- `2026-10-11-scope-direction-briefing.md`：网页交互入口与按联系人发微信的方向决策简报。

上述记录按原样保留在 `changelog/`，未按保留策略清理；如需归档应在单独任务中处理。

已按保留策略移出工作区（此前提交周期的条目，仍可用 `git show <commit>:changelog/<原文件名>` 取回）：

- `2026-10-09-stale-doc-cleanup.md`：清理与 ADR-009 不一致的过期文档描述。其结论已被本次清理复核并保留在 `docs/02`、`docs/04`、`docs/07`、`docs/11` 与根 `README` 中。
- `2026-10-05-wechat-spike-b-readiness.md`：微信 Spike B 前置可行性核对（历史环境快照含已移除的 .NET 版本信息，不再具参考价值）。
- `2026-10-05-changelog-policy-and-cleanup.md`：changelog 记录时机调整与目录清理（策略本身已固化在本文件）。

## 读取约定

任务开始时只需读：本文件 → 上表索引 → 与任务最相关的近期记录。
不要遍历历史条目；需要旧条目时先
`git log --diff-filter=D --name-only -- changelog/` 找到移除它的提交，
再用 `git show <commit>:changelog/<原文件名>` 取回。

## 强制范围

按**提交**记录：一条记录对应一个逻辑任务，在提交前写好并与改动一起提交。

- 有提交的任务必须记录：需求/架构/代码/故障分析、文件增删改、依赖与配置变更、
  构建/测试/联调/部署/回滚、失败尝试与阻塞调查。
- 没有提交的纯问答任务不必记录；只有结论需要被后续工作复用时才补一条。

## 文件命名

每个逻辑任务使用一个文件：

```text
YYYY-MM-DD-short-topic.md
```

`short-topic` 使用简短、稳定的英文 kebab-case。当天同名任务使用
`YYYY-MM-DD-short-topic-2.md`、`-3.md` 递增，不覆盖旧记录。

## 更新时机

1. 在**提交前**写一次，并与它描述的改动一起 `git add`。
2. 一条记录只描述一个逻辑任务，不在每个中间步骤反复改写。
3. 内容聚焦“分析了什么、得出什么结论、实际做了什么、验证状态如何”，用几条密集的
   事实说明，不写逐步操作流水账：不重述 diff、不逐条列举琐碎改动、不粘贴命令原始输出。
4. 提交前对照实际 diff、命令结果与 `git status` 做一次复核。

记录必须在改动仍可核实时写出：不要把多个任务事后补写成无法核实的事后总结。

## 状态词

验证项只使用：

- `PASSED`：已执行且通过。
- `FAILED`：已执行但失败。
- `NOT_EXECUTED`：未执行，并说明原因。
- `BLOCKED`：受明确外部条件阻塞，并说明解除条件。

## 模板

```markdown
# <任务标题>

## 元信息

- 日期：YYYY-MM-DD
- 状态：进行中 / 已完成 / 受阻
- 环境：操作系统、关键运行时；未知项写“未确认”

## 目标

- 本次任务要达成的可验证结果。

## 上下文与证据

- 阅读的文档、代码、配置和历史记录。
- 与任务有关的现状，不粘贴大段原文或原始日志。

## 分析与决策

- 可复核的判断、依据、备选方案和取舍。
- 记录最终采用或拒绝方案的原因。

## 操作记录

1. 执行了什么操作。
   - 结果：成功 / 失败 / 部分完成。
   - 影响：涉及的文件、模块或环境。

## 文件变更

- `path/to/file`：改动内容及原因。

## 验证

| 命令或检查 | 状态 | 结果 |
|---|---|---|
| `<command>` | PASSED / FAILED / NOT_EXECUTED / BLOCKED | 简明结果或原因 |

## 问题与处理

- 现象：
- 根因：
- 处理：
- 结果：

没有问题时写“无”。

## 风险与限制

- 尚未验证的环境、残留风险和后续触发条件。

## 最终结果

- 已完成的结果、未完成项和下一步。
```

按任务删去完全不适用的空项，但不得删除“验证”“风险与限制”和“最终结果”。
各节写要点即可：模板是格式约束，不是必须写满的清单，宁少勿冗。

## 历史清理策略

1. 当前提交周期之外的记录不保留在工作区：清理时从 `changelog/` 移除，作为一次提交的一部分。
2. 清理只作用于工作区，不改变 git 历史：被移除的条目仍可用
   `git show <commit>:changelog/<原文件名>` 取回。
3. 清理前必须确认目标文件**已提交**（`git ls-files` 可查到）；未提交的条目不得直接删除。
4. 需要长期留存的关键事实不得依赖 changelog 条目驻留，应写入长期文档：
   里程碑状态、验证证据、精确数字与 CI run id 记入 `docs/08-development-status.md`，
   技术决策与停止条件记入 `docs/06-decisions-and-risks.md`。
5. 清理属于文档整理任务，其本身仍需一条记录说明清理范围。

## 内容边界

记录事实、证据摘要、决策理由和可复现结果，不记录：

- 模型隐藏思维链、逐字内部推理或无结论的自言自语。
- 密钥、令牌、Cookie、账号、个人信息和真实聊天正文。
- 未脱敏截图、数据库、浏览器 Profile 或大段原始日志。
- 与任务无关的本机信息。

敏感信息只记录为“已配置”“已脱敏”或“未提供”。命令输出较长时记录关键结论及
必要错误摘要，不复制完整输出。
