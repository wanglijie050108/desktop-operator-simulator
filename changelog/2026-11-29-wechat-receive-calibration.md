# 微信接收校准、发送会话校验与 20 轮接收 Spike（代码完成，实机 BLOCKED）

## 元信息

- 日期：2026-11-29
- 状态：代码与单元测试完成；20 轮实机接收 **BLOCKED**
- 环境：Windows 11 build 26200；Python 3.11.17（uv）；微信 4.2.1.9 / 4.1.12.26

## 目标

- 校准微信接收解析：使用已知 `current_chat_name_label` / `chat_message_list`，只从消息列表提取消息。
- 验证 HMAC 指纹去重，修复轮询时刻分钟桶导致的跨分钟重复。
- 发送前用 HMAC 校验当前会话标题，避免回复发到错误会话。
- 新增 20 轮“接收 → 去重 → 回复”Spike 及单测。
- 遵守 ADR-011：不使用跨进程读写微信内存的热激活方案。

## 上下文与证据

- 阶段 0 只读取证（2026-11-29）：
  - 微信 4.2.1.9：**4 个节点**，仅 `Qt51514QWindowIcon` / `MMUIRenderSubWindowHW` 空壳；
  - 微信 4.1.12.26：**3 个节点**，同样空壳；
  - 微信 4.1.8.28：**3 个节点**，置前后 `WM_GETOBJECT` 仍为 0；
  - 微信 4.1.8.107：**2 个节点**，`WM_GETOBJECT` 仍为 0；
  - `WM_GETOBJECT(OBJID_CLIENT)` 返回 **0**，窗口未注册 UIA 提供程序；
  - 开启讲述人后重建微信并再次取证，仍只有空壳节点。
- 报告：
  - `data/artifacts/reports/wechat-uia-20261129-143453648107.json`
  - `data/artifacts/reports/wechat-uia-20261129-144242129968.json`
  - `data/artifacts/reports/wechat-uia-20261129-144440759260.json`
- 公开资料显示微信 4.1.13+ 关闭 UIA 导出，4.1.8.107 仍可用；新账号可能即使开讲述人也拿不到控件树。写 `Weixin.dll` 内存的热激活超出安全边界，未采用。
- 因此真实消息条目结构仍**未校准**；本次只实现严格、可测试的解析骨架，不声称接收链路已验证。

## 分析与决策

- 接收解析改为 fail-closed：没有 `chat_message_list` 就返回空，不再回退到“所有可见 Text”。
- 消息条目只取消息列表子树中最浅层的 `ListItem`；内容优先条目 Name，否则取最长可见子文本。
- 自身消息优先按结构识别；当前无校准结构，提供 `ignored_content_prefixes`（Spike 使用 `【HOS-ACK】`）作为有限兜底，并明确不是完整双工。
- 指纹改为 `visible-message-v2`：会话 + 发送者 + 规范化文本 + 可见顺序；不再包含轮询时刻分钟桶。稳定 `source_message_id` 仍优先。
- 发送校验：`read_conversation_title` 读取标题，`HMAC("conversation", title)` 与 `conversationId` 比较；不一致/缺失/未配置 key 都失败关闭，不发送。
- `AGENT_WECHAT_SEND_ENABLED=true` 现在要求 `AGENT_IDENTITY_KEY`，避免“无法校验也照发”。
- 20 轮 Spike 采用半自动：工具逐轮提示唯一探测文本，操作者用手机/第二账号发送；工具读取、去重、回复、读回。

## 操作记录

1. 重写 `wechat_source.py` 的接收解析与自身消息前缀过滤。
2. 修改 `wechat_ingress.py` 指纹材料并更新回归测试。
3. 新增 `windows_backend.read_conversation_title`、`windows_executor` 会话 HMAC 校验、`config`/`main` 的 key 注入。
4. 新增 `wechat_receive_spike.py`、入口点、npm 脚本与单测。
5. 同步 `docs/03`、`docs/07`、`docs/08`、`docs/09`、`README`。
6. 复跑全量质量门与 UI 测试。

## 文件变更

- `apps/desktop-agent-python/src/desktop_agent/wechat_source.py`：严格消息列表/标题解析、前缀过滤。
- `apps/desktop-agent-python/src/desktop_agent/wechat_ingress.py`：指纹 v2，移除轮询时刻分钟桶。
- `apps/desktop-agent-python/src/desktop_agent/windows_backend.py`：`read_conversation_title`。
- `apps/desktop-agent-python/src/desktop_agent/windows_executor.py`：发送前 HMAC 会话校验与新错误码。
- `apps/desktop-agent-python/src/desktop_agent/config.py`：发送启用要求 identity key。
- `apps/desktop-agent-python/src/desktop_agent/main.py`：注入会话 HMAC 计算。
- `apps/desktop-agent-python/src/desktop_agent/wechat_receive_spike.py`（新）：20 轮接收/去重/回复 Spike。
- `apps/desktop-agent-python/pyproject.toml`、`package.json`：新入口/命令。
- 测试：`test_wechat_source.py`、`test_wechat_ingress.py`、`test_wechat_receive_spike.py`（新）、`test_windows_executor.py`、`test_config.py`、`test_notepad_*_spike.py`（补协议方法）。
- 文档：`docs/03`、`docs/07`、`docs/08`、`docs/09`、`README.md`。

## 验证

| 命令或检查 | 状态 | 结果 |
|---|---|---|
| 定向 pytest（微信解析/指纹/接收 Spike/执行器/配置） | PASSED | 123 passed |
| `npm run check:python` | PASSED | 318 passed / 2 skipped；覆盖率 92.48%；mypy 0 错误 |
| `npm run check` | PASSED | Node 374、契约 10、Python 318/2、M1 集成 passed |
| `npm run test:ui:m3` | PASSED | 12 passed |
| `git diff --check` | PASSED | 无空白错误 |
| 真实 20 轮“接收 → 去重 → 回复” | **BLOCKED** | 当前微信无 UIA 提供程序（4/3 节点，WM_GETOBJECT=0），Spike 无法读取消息；未执行 |
| 真实消息条目结构校准 | **NOT_EXECUTED** | 缺可用控件树 |
| 发送会话校验实机验证 | **NOT_EXECUTED** | 缺可用控件树；仅有假后端单测 |

## 风险与限制

- 当前目标机无法提供微信 UIA 控件树；接收解析的消息条目结构、自身消息识别均未实机校准。不得把本记录表述为“微信接收已通过”。
- 指纹去掉分钟桶后，同一会话内相同文本且相同可见顺序的消息可能被当作重复；这是为跨轮询稳定性做的取舍，已由 `visible_index` 区分大多数重复。
- 自身消息过滤目前是前缀兜底（`【HOS-ACK】`），不是结构识别；生产 ingress 仍需在可用控件树上校准。
- 发送校验要求 `AGENT_IDENTITY_KEY`；已有仅发送、未配置 key 的部署需要补配置，否则发送失败关闭。
- 20 轮 Spike 需操作者逐条发送，耗时约 15–25 分钟。

## 最终结果

- 接收解析、指纹、发送会话校验、接收 Spike 与单测已完成；全量质量门和 UI 测试通过。
- 真实 20 轮接收验收 **BLOCKED**：当前微信版本/账号不暴露 UIA。下一步需换到可用环境（例如 4.1.8.107 且账号曾启用无障碍，或 2026-11-17 取证所在的机器/账号），再执行 `npm run test:spike:m0:wechat-receive` 并据实更新 `docs/08`。
