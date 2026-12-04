# 微信视觉收发完整闭环、Win32 前台激活与微信纯文本回复

## 元信息

- 日期：2026-12-04
- 状态：已完成（真实微信 4.x 2/2 视觉收发回执通过、真实微信 4.x 单轮端到端 AI 问答自动回复闭环实测通过、全仓库单测与跨进程闭环集成通过；20 轮视觉收+视觉发与 M3 真实购物站点待后续执行）
- 环境：Windows 11 Home build 26300（`Windows-10-10.0.26300-SP0`）；`2560×1600 @ 144 DPI`；Python `3.11.9`（`pywinauto 0.6.9`）；Node `v24.20.0`；Control Server 对接腾讯云 Token Plan `hy4-flash`（`/plan/v3`）

## 目标

- 打通“手机微信发指令 → 电脑视觉增量接收（防历史/滚动重放）→ Control Server 调用大模型问答 → 视觉核验会话标题与输入栏坐标 → Win32 自动切微信前台并发送纯文本回复”的真实端到端闭环，使其在 `WM_GETOBJECT=0`（空 Qt UIA 壳）的微信 4.2.x 上开箱可用。

## 上下文与证据

- **实机联调与问题解决**：
  - 在真实微信 4.x 上运行 `WECHAT_VISUAL_REPLY_MODE=visual` 时，两轮均成功完成视觉接收与去重（`received_matches: 1`、`dedupe_suppressed: true`），但在回复发送阶段因 `TARGET_WINDOW_NOT_FOREGROUND` 失败：核查 `pywinauto.controls.uiawrapper.UIAWrapper.set_focus` 源码确认其仅调用 UIA `SetFocus()`，在 `WM_GETOBJECT=0` 的微信 4.2.x 上不会触发 Win32 切前台。补充 Win32 `ShowWindow` + `BringWindowToTop` + `SetForegroundWindow`（及 Windows 前台锁下的 `AttachThreadInput` 附加/解绑回退）后，实机 2/2 视觉收发闭环立即通过。
  - 在实时端到端联调中确认：未带 `#助手` 前缀的普通聊天按策略静默忽略；带 `#助手 问AI：...` 前缀的指令成功触发大模型回答并回发手机；应用户反馈将原本带有 `任务 <shortCode> 已完成` / `来源：...；耗时：...ms` 与 Markdown 标记的回复精简为适合微信阅读的纯文本正文（任务状态、来源与耗时仍完整保留在 SQLite 与管理台）。
- **实机报告与实时证据（脱敏，零明文隐私落盘）**：
  - 2 轮视觉收发回执报告：`apps/desktop-agent-python/data/artifacts/desktop-agent/reports/wechat-visual-receive-spike-20261204-104927695927.json`（`reply_mode: "visual"`、**`2/2`（100%）通过**、`reply_sent: true`、`error_counts: {}`、`setup_error: null`）。
  - 实时端到端微信 AI 问答：`OpenAiAiQuestionAdapter` 对接 `.env` Token Plan `hy4-flash` 实测 `1,780 ms` 返回中文回答；真实微信 4.x 单聊窗口发送 `#助手 问AI：...` 后由 Desktop Agent 自动核验标题、点进输入框并回发结果（普通无前缀消息保持静默忽略）。

## 分析与决策

1. **Control Server LLM 问答直连与桌面回复接线**：
   - 新增 `apps/control-server/src/adapters/openai-ai-question-adapter.ts`（零新依赖，Node 内置 `fetch`），受 `AI_QUESTION_PROVIDER=llm` 门控（默认未启用保持 fail-closed）。
   - `apps/control-server/src/config.ts` 与 `server.ts` 新增 `ENABLE_DESKTOP_CHAT_REPLY=true` 与 `aiLlm` 装配。
   - 新增纯函数域模块 `apps/control-server/src/domain/chat-reply-format.ts`（`formatChatPlainText`）清理 Markdown 标题/粗体/斜体/代码块/引用并统一 `1. `/`• ` 列表，更新 `AiQuestionWorkflow.formatReply` 仅回传精简纯文本正文（数据库仍保留完整 `result.source` 与 `durationMs`）。
2. **Python 滚动增量过滤与视觉回复执行**：
   - `wechat_visual_source.py` 新增 `extract_new_peer_messages` 与 `WeChatVisualMessageSource(incremental_only=True, skip_initial_messages=True)`：启动时跳过既有历史消息，之后通过后缀-前缀重叠及底部锚点回退忽略因自我回复上滚导致的旧消息重现，并为每条新触发消息分配单调 `visual-seq-*` `source_message_id`；`main.py` 默认开启增量防重放模式。
   - 新增 `VisualWeChatReplyHelper`（复用自适应分隔线检测与回环视觉标题读取，若标题缺失/不匹配或未检测到输入框底线则 fail-closed 拒发）与 `compute_composer_click_point`。
   - `windows_backend.py` 新增 `send_chat_text_at_point` 并在 `activate()` 补齐 Win32 前台激活及 `AttachThreadInput` 回退；`windows_executor.py` 通过独立 `@runtime_checkable` `VisualWeChatBackendProtocol` 支持 `AGENT_WECHAT_SEND_MODE=uia|visual|auto`。
   - 新增只读脱敏脚本 `wechat_identity.py` 与 `npm run helper:wechat-ids` 快速计算 `trustedSenderId` / `conversationId` HMAC。

## 文件变更

- `apps/control-server/src/adapters/openai-ai-question-adapter.ts`、`test/openai-ai-question-adapter.test.ts`：OpenAI 兼容 LLM 问答适配器及提示词纯文本规则与单测。
- `apps/control-server/src/domain/chat-reply-format.ts`、`test/chat-reply-format.test.ts`：Markdown 转微信纯文本格式化及单测。
- `apps/control-server/src/application/ai-question-workflow.ts`、`test/ai-question-workflow.test.ts`：精简 AI 微信回复头尾并对齐工作流单测。
- `apps/control-server/src/config.ts`、`src/server.ts`、`test/config.test.ts`、`.env.example`：`ENABLE_DESKTOP_CHAT_REPLY` 与 `AI_QUESTION_PROVIDER=llm` 开关接线与模板说明。
- `apps/desktop-agent-python/src/desktop_agent/wechat_visual_source.py`、`tests/test_wechat_visual_source.py`：滚动安全增量接收、`VisualWeChatReplyHelper`、`extract_sync`、`compute_composer_click_point` 与单测。
- `apps/desktop-agent-python/src/desktop_agent/windows_backend.py`、`tests/test_windows_backend.py`：`send_chat_text_at_point`、`activate()` Win32 + `AttachThreadInput` 前台激活回退与单测。
- `apps/desktop-agent-python/src/desktop_agent/windows_executor.py`、`tests/test_windows_executor.py`：`VisualWeChatBackendProtocol` 与 `wechat_send_mode`（`uia`/`visual`/`auto`）标题核验+发送回退与单测。
- `apps/desktop-agent-python/src/desktop_agent/config.py`、`main.py`、`wechat_identity.py`、`wechat_visual_receive_spike.py`、`tests/test_config.py`、`test_wechat_ingress.py`、`test_wechat_visual_receive_spike.py`：配置开关、`main.py` 增量与视觉回复装配、`wechat_identity` 脱敏助手与 `WECHAT_VISUAL_REPLY_MODE=visual|auto` 支持。
- `tests/integration/visual-wechat-closed-loop.mjs`、`package.json`：新增 `test:integration:m2:visual-closed-loop` 与 `helper:wechat-ids`。
- `changelog/README.md`、`changelog/2026-12-04-wechat-visual-closed-loop.md`、`docs/08-development-status.md`：记录闭环实现与实机验证现状。

## 验证

| 命令或检查 | 状态 | 结果 |
|---|---|---|
| `npm run test:spike:m0:wechat-visual-receive`（真实微信 4.x，2 轮，`reply_mode=visual`） | PASSED | `2/2`（100%），两轮均视觉识别并自动切前台点击输入框发回 `【HOS-VACK】`，报告 `wechat-visual-receive-spike-20261204-104927695927.json` |
| 真实微信 4.x 端到端 AI 问答联调（`#助手 问AI：...`） | PASSED | 手机发送带前缀指令后自动识别、调 `hy4-flash` 解答并切前台自动回发微信；普通无前缀聊天保持静默忽略 |
| `OpenAiAiQuestionAdapter` 实时冒烟（`.env` Token Plan `hy4-flash`） | PASSED | `1,780 ms` 返回 38 字中文回答 |
| `npm run helper:wechat-ids` | PASSED | 脱敏输出 `trustedSenderId` 与 `conversationId` |
| `$env:UV_FROZEN = "1"; npm run check` | PASSED | Node 格式/ESLint/类型/构建全绿；`@hos/control-server` 34 文件 **456 通过**（覆盖率 92.94% / 函数 90.00%）；`@hos/contracts` **10 通过**；Python ruff/mypy（42 文件 0 错误）/pytest **349 通过 / 2 跳过**（覆盖率 90.71%）；M1 集成通过 |
| `npm run test:integration:m2:visual-wechat` | PASSED | 跨进程视觉接收集成通过（`visionCalls: 1`） |
| `npm run test:integration:m2:visual-closed-loop` | PASSED | 跨进程“忽略基线→增量接收→LLM 问答→视觉核验标题并回复→滚动不重播”闭环通过（`state: "SUCCEEDED"`、`llmCalls: 1`、`visionCalls: 4`、`repliesSent: 1`） |
| `git diff --check` | PASSED | 无空白或行尾问题 |

## 风险与限制

- 当前真实微信 4.x 的 `reply_mode="visual"` 收发回执已完成 **2/2** 实机通过、端到端 AI 问答已完成实机验证；完整 **20 轮**“视觉接收 + 视觉自动回复”耐久统计、排版更新后的二次实时复测、M3 真实购物站点 Playwright 适配与 M4 两秒急停/8 小时稳定性仍有待后续完成。

## 最终结果

- 已完整打通微信 4.2.x（`WM_GETOBJECT=0`）上的“视觉增量接收 → AI 问答 → 视觉核验标题 → Win32 自动激活并发送纯文本回复”端到端闭环，具备继续开展 M3 真实购物站点比价导购开发与联调的基础。
