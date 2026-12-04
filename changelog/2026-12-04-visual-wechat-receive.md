# 落地基于窗口截图与多模态视觉的微信接收链路

## 元信息

- 日期：2026-12-04
- 状态：已完成（跨平台/跨进程模拟验证通过；真实微信窗口实测 NOT_EXECUTED）
- 环境：Windows 11 Home build 26200（2560×1600@DPI 144）；Node v24.20.0；Python 3.11.9（uv）

## 目标

- 在不触碰跨进程读写内存、破解本地库等安全红线的前提下，按导师建议实现“打开聊天窗口 + 固定区域截图 + AI 视觉识别”的微信接收链路，并通过单元与跨进程集成测试。

## 上下文与证据

- `docs/08-development-status.md` 与 `docs/15-progress-report.md` 记录微信 4.2.1.9 / 4.1.8.107 / 4.2.1.11 仅暴露 2–4 个 Qt 空壳节点（`WM_GETOBJECT=0`），UIA 接收阻塞。
- ADR-010 D2/D3/D9 规定：AI 调用位于 Control Server（内置 `fetch`、不新增 npm 包），Python Agent 只负责受控观察/执行；结构树不可用时允许“截图 + 多模态视觉”作为观察兜底。
- 本机基线排查：`eslint .` 因 `eslint.config.mjs` 未忽略 gitignored 的 `data/`（含本地 `data/browser-profile/edge-ai`）而报错；本机 `Weixin.exe` 当前无可见聊天窗口（`window_count=0`），且未配置实测多模态 API Key。

## 分析与决策

- **只采纳“窗口截图 + AI 视觉”，不采用“固定坐标鼠标拖选复制”**：鼠标拖选会污染剪贴板、抢占前台，且无法稳定区分自身回复与对方消息；视觉识别可通过左右气泡位置区分 `peer`（左侧）与 `self`（右侧）。
- **所有权与传输边界**：Python 侧 `capture_window_png` 仅在内存生成 PNG，使用窗口相对归一化比例裁剪、检测全黑/纯色废帧（`CAPTURE_IMAGE_BLANK`）、经 32×32 灰度帧差门控跳过静态画面，再通过回环 HTTP（`ProxyHandler({})` 绕过系统代理）调用 Control Server `POST /api/v1/vision/chat-extract`；不将模型或 API Key 放入 Python Agent，也不受 WebSocket 64KB 帧上限限制。
- **回落与去重**：Control Server 未配置 `VISION_API_BASE`/`LLM_API_BASE` 时失败关闭为 `503 VISION_NOT_CONFIGURED`；Python 侧过滤 `self` 气泡后复用 `WeChatMessagePump` 的 `IdentityHasher` 与 `MessageDeduplicator`，确保与现有 `TRUSTED_SENDER_IDS` 和去重语义一致。

## 文件变更

- `eslint.config.mjs`：在 `ignores` 中添加 `**/data/**`。
- `apps/control-server/src/adapters/adapter-error.ts`：新增 `VISION_NOT_CONFIGURED`、`VISION_UNAVAILABLE`、`VISION_EXTRACTION_INVALID`。
- `apps/control-server/src/adapters/vision-chat-extractor.ts`、`test/vision-chat-extractor.test.ts`：OpenAI 兼容多模态视觉提取适配器与单元测试。
- `apps/control-server/src/config.ts`、`src/server.ts`、`src/app.ts`、`test/app.test.ts`、`test/config.test.ts`、`contracts/openapi.yaml`：新增 `POST /api/v1/vision/chat-extract` 端点、配置加载与契约定义。
- `apps/desktop-agent-python/src/desktop_agent/windows_backend.py`：新增内存截图 `capture_window_png`。
- `apps/desktop-agent-python/src/desktop_agent/wechat_visual_source.py`、`tests/test_wechat_visual_source.py`：归一化区域裁剪、废帧校验、帧差门控、环回提取客户端与视觉消息源。
- `apps/desktop-agent-python/src/desktop_agent/config.py`、`src/desktop_agent/main.py`、`tests/test_config.py`：新增 `AGENT_WECHAT_INGRESS_MODE=visual` 与相关配置校验。
- `apps/desktop-agent-python/src/desktop_agent/wechat_visual_receive_spike.py`、`tests/test_wechat_visual_receive_spike.py`、`pyproject.toml`、`package.json`：新增只读视觉预检与 20 轮视觉接收 Spike。
- `tests/integration/visual-wechat-receive.mjs`：新增 Python 视觉源 → Control Server 视觉提取 → WebSocket → `AI_QUESTION` 任务的跨进程集成测试。
- `docs/08-development-status.md`、`README.md`、`changelog/README.md`：同步事实状态、使用命令与索引。

## 验证

| 命令或检查 | 状态 | 结果 |
|---|---|---|
| `UV_FROZEN=1 npm run check` | PASSED | 含 Node format/lint/typecheck/437+10 测试/build、Python ruff/mypy/332+2 测试（90.79% 覆盖率）、M1 集成 |
| `npm run test:integration:m2:visual-wechat` | PASSED | 跨进程 `AI_QUESTION` 闭环通过，帧差门控生效（`visionCalls: 1`） |
| `npm run test:ui:m3` | PASSED | 管理台 Playwright 12/12 |
| `npm run test:spike:m0:wechat-visual-inspect` | NOT_EXECUTED | 本机 `Weixin.exe` 当前无可见窗口（`window_count=0`），需操作者打开专测单聊窗口后实测 |
| `npm run test:spike:m0:wechat-visual-receive` | NOT_EXECUTED | 需先打开测试单聊窗口并配置实测 `VISION_API_BASE`/`LLM_API_BASE` 与密钥 |

## 问题与处理

- 现象：`npm run check` 初次运行在 `eslint .` 报错，命中 `data/browser-profile/edge-ai` 下外部扩展 JS；Python 测试初次收集因 `config.py -> wechat_visual_source.py -> wechat_source.py -> uia_inspection.py -> config.py` 出现循环导入；跨进程集成脚本初次运行因 `AgentOptions` 未开启 `windows_automation_enabled` 被校验拒绝。
- 处理：将 `**/data/**` 加入 `eslint.config.mjs` `ignores`；移除 `wechat_visual_source.py` 对 `wechat_source.py` 的导入并在环回 HTTP 客户端显式使用 `ProxyHandler({})`；在集成脚本补齐 `windows_automation_enabled=True` 与进程白名单。
- 结果：全部自动化与跨进程检查转绿。

## 风险与限制

- 真实微信 4.2.x 窗口是否能通过 `capture_as_image()` 取得非黑屏画面、以及真实多模态模型对左右气泡的识别延迟与准确率，均**尚未实机验证**；若实机截图黑屏或识别率不足，应按导师回复口径切换支持 UIA 的聊天工具或使用“发送真实 + 接收夹具”。
- 若目标机微信 4.2.x 同时未暴露 `chat_input_field`/`current_chat_name_label` UIA 控件，视觉方案仅解决**接收侧**，发送侧仍依赖 UIA 可用环境（如 2026-11-17 实机通过的 4.x 环境）。

## 最终结果

- 微信视觉接收的跨平台代码、契约、单测、20 轮 Spike 工具与跨进程集成测试均已就绪并通过；下一步由操作者在桌面打开专测微信窗口执行 `test:spike:m0:wechat-visual-inspect` 验证截图可用性并配置多模态模型实测 20 轮，同时并行推进 M3 真实购物站点 Adapter。
