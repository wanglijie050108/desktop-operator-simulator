# 微信视觉接收链路实机适配、自适应布局与 20/20 验收通过

## 元信息

- 日期：2026-12-04
- 状态：已完成（真实微信 4.x 单聊窗口预检、2/2 试跑及正式 20/20 视觉接收验收通过；`reply_mode="none"`）
- 环境：Windows 11 Home build 26300（`Windows-10-10.0.26300-SP0`）；`2560×1600 @ 144 DPI`；Python `3.11.9`（`pywinauto 0.6.9`）；Node `v24.20.0`；Control Server 经 `.env` 对接腾讯云 Token Plan `hy4-flash`（`/plan/v3`）

## 目标

- 在真实桌面微信 4.x（`Weixin.exe`，`WM_GETOBJECT=0`、仅暴露空 Qt UIA 壳节点）单聊窗口上，联调并验收“窗口截图 + 多模态视觉提取 + 指纹去重”接收链路，解决固定裁剪比例在窗口缩放/DPI 变化下的切偏问题以及窗口最小化/空矩形截图崩溃缺陷，取得正式 20 轮实机验收报告。

## 上下文与证据

- **实机联调与故障定位**：
  - 首轮与次轮实机测试分别出现偶发 `VISION_EXTRACTION_INVALID`（`502`）、`30s` 超时与底部最新气泡被固定下界 `0.77` 截断的问题；开启临时台面日志 `WECHAT_VISUAL_SPIKE_TRACE=1` 后，验证到前一条探针被新消息推高进入视野后可 100% 精准识别，从而确认根因是固定下界裁切过窄。
  - 操作者随后指出“实验时窗口大小与分栏并不固定，不能靠写死裁剪比例”。据此将默认策略由固定归一化坐标升级为**基于截图分隔线与面板跃变的动态布局自检测**（同时保留环境变量 `AGENT_WECHAT_VISUAL_MESSAGE_REGION` 显式覆盖）。
  - 在 `test:spike:m0:wechat-visual-inspect` 实机排查中发现，当目标微信窗口最小化或 UIA 矩形宽高为 `0×0` 时，`pywinauto` 的 `capture_as_image()` 返回 `None`，引发未保护 `AttributeError`；已补充最小化检测与 Win32 `GetWindowRect` + `ImageGrab.grab` 回退路径。
- **实机验收报告（仅保留哈希、尺寸与耗时指标，零明文隐私落盘）**：
  - 只读截图预检：`apps/desktop-agent-python/data/artifacts/desktop-agent/reports/wechat-visual-inspect-20261204-090034004101.json`（`windowSize: [1298, 1537]`、`layoutMode: "auto_dividers"`、`messageRegion: [0.3606, 0.0755, 0.99, 0.8484]`、`usable: true`、`nonBlackRatio: 1.0`）。
  - 2 轮试跑：`apps/desktop-agent-python/data/artifacts/desktop-agent/reports/wechat-visual-receive-spike-20261204-091157157993.json`（`2/2` 通过、`success_rate: 1.0`、`error_counts: {}`）。
  - 正式 20 轮验收：`apps/desktop-agent-python/data/artifacts/desktop-agent/reports/wechat-visual-receive-spike-20261204-092416782515.json`（`20/20` 通过、`success_rate: 1.0`、`error_counts: {}`、`setup_error: null`、`reply_mode: "none"`；全部 20 轮 `received_matches: 1` 且 `dedupe_suppressed: true`，单轮人机节奏耗时 `12,856 ms` ~ `75,766 ms`）。

## 分析与决策

1. **视觉提取容错与超长尾稳定**：`apps/control-server/src/adapters/vision-chat-extractor.ts` 与 `apps/control-server/src/app.ts` 将默认视觉提取超时由 `30,000 ms` 提升至 `45,000 ms`，提示词显式要求逐字原样转写且忽略底部输入框/工具栏，`coerceExtraction` 跳过空白气泡文本并在模型省略 `positionIndex` 时按数组下标回填。
2. **动态结构布局自检测（替代固定比例）**：在 `apps/desktop-agent-python/src/desktop_agent/wechat_visual_source.py` 中为 `PillowImageProcessor` 新增 `detect_chat_layout`：纯内存灰度像素扫描左栏竖分隔线/色差跃变（`left`，独立弹窗无侧栏自动收紧到 `~0.01`）、顶部标题栏底线（`top`）与底部输入框上沿分隔线（`bottom`，未命中时保底 `0.92`）。`WeChatVisualMessageSource.poll()` 默认每帧自适应并在布局边界移动超过 `0.01` 时自动重置帧差分门控。
3. **帧差参数与 Spike 鲁棒性**：`wechat_visual_source.py` 将送图最大宽度提升至 `1,600`，将 `frame_changed` 调整为 `min_changed_fraction=0.015`、`min_mean_delta=2.0`；`wechat_visual_receive_spike.py` 增加 NFKC/中文方括号/空白容错匹配、对瞬态错误（`VISION_UNAVAILABLE`/`VISION_EXTRACTION_INVALID`/`CAPTURE_IMAGE_BLANK`）自动重试以及默认关闭的控制台级 `WECHAT_VISUAL_SPIKE_TRACE=1` 诊断输出（绝不写入报告 JSON）。
4. **窗口最小化与空矩形截图保护**：`windows_backend.py` 新增 `_capture_window_image`，针对 `capture_as_image() is None` 区分 `TARGET_WINDOW_MINIMIZED`（`IsIconic`）、Win32 `GetWindowRect` + `ImageGrab.grab` 回退截图与 `CAPTURE_IMAGE_BLANK`。

## 文件变更

- `apps/control-server/src/adapters/vision-chat-extractor.ts`、`apps/control-server/src/app.ts`：视觉提取超时增至 `45,000 ms`、提示词增补忽略底部输入框/不插空格规则、`coerceExtraction` 兼容处理。
- `apps/control-server/test/config.test.ts`、`apps/control-server/test/vision-chat-extractor.test.ts`：对齐 `45,000 ms` 默认超时与解析单测。
- `apps/desktop-agent-python/src/desktop_agent/wechat_visual_source.py`：实现 `DetectedChatLayout`、`PillowImageProcessor.detect_chat_layout`、`parse_optional_message_region` 与 `WeChatVisualMessageSource` 动态缩放自适应；放宽 `DEFAULT_MESSAGE_REGION` 兜底下界至 `0.88` 并提高 `DEFAULT_IMAGE_MAX_WIDTH` 至 `1,600`。
- `apps/desktop-agent-python/src/desktop_agent/config.py`、`apps/desktop-agent-python/src/desktop_agent/wechat_visual_receive_spike.py`、`.env.example`：`AGENT_WECHAT_VISUAL_MESSAGE_REGION` 默认为动态 `auto`，`inspect` 报告增记 `layout_mode` 与 `message_region`，接收 Spike 增加瞬态重试与 opt-in 控制台 trace。
- `apps/desktop-agent-python/src/desktop_agent/windows_backend.py`：新增 `_capture_window_image` 处理最小化错误与 Win32 截图回退。
- `apps/desktop-agent-python/tests/test_wechat_visual_source.py`、`test_wechat_visual_receive_spike.py`、`test_config.py`、`test_windows_backend.py`：补齐多尺寸/暗亮主题/独立弹窗/运行中缩放、`auto` 解析、trace 不落盘与最小化截图回退单测。
- `docs/08-development-status.md`、`changelog/README.md`、`changelog/2026-12-04-wechat-visual-receive-live-20-of-20.md`：更新实机 20/20 验收状态与变更记录。

## 验证

| 命令或检查 | 状态 | 结果 |
|---|---|---|
| `npm run test:spike:m0:wechat-visual-inspect`（真实微信 4.x 半屏窗口） | PASSED | `1298×1537`、`layoutMode: "auto_dividers"`、`messageRegion: [0.3606, 0.0755, 0.99, 0.8484]`、`nonBlackRatio: 1.0` |
| `npm run test:spike:m0:wechat-visual-receive`（2 轮试跑，`reply_mode=none`） | PASSED | `2/2`（100%），`error_counts: {}`，报告 `wechat-visual-receive-spike-20261204-091157157993.json` |
| `npm run test:spike:m0:wechat-visual-receive`（正式 20 轮，`reply_mode=none`） | PASSED | **`20/20`（100%）**，`error_counts: {}`，全部去重命中，报告 `wechat-visual-receive-spike-20261204-092416782515.json` |
| `$env:UV_FROZEN = "1"; npm run check`（布局自适应后最近一次全门） | PASSED | `@hos/control-server` 437 项、`@hos/contracts` 10 项、Python 340 项通过 / 2 跳过（91.02%）、M1 Python 集成通过 |
| `$env:UV_FROZEN = "1"; npm run check:python`（`windows_backend` 最小化保护后） | PASSED | ruff/mypy（41 文件 0 错误）/pytest **341 通过 / 2 跳过**（覆盖率 91.05%） |
| `npm run test:integration:m2:visual-wechat` | PASSED | 跨进程 `AI_QUESTION` 视觉接收闭环通过（`visionCalls: 1`） |
| `git diff --check` | PASSED | 无空白或行尾格式错误 |

## 风险与限制

- 本次 20/20 验收采用 `WECHAT_VISUAL_REPLY_MODE=none` 专注验证“视觉接收 + 去重”；“视觉接收 + 微信 UIA 自动回复 + Control Server 全链路演示”仍待后续实机联合演练。
- 微信基于 UIA 树的接收路径仍受 `WM_GETOBJECT=0` 阻塞，视觉链路是当前微信 4.x 合规兜底方案，需确保目标聊天窗口在桌面可见且未被其他窗口遮挡。
- M3 真实购物站点 Playwright 适配与实时端到端导购任务仍待后续实现与实机验收。

## 最终结果

- 微信 4.x 视觉接收链路已通过全自动布局自检测适配任意窗口大小与分栏比例，并在真实 Windows 11 + 微信 4.x + 腾讯云 Token Plan `hy4-flash` 环境下取得 **20/20（100%）** 实机接收验收证据，现已具备与 20/20 微信发送能力联动开展真实端到端演示的条件。
