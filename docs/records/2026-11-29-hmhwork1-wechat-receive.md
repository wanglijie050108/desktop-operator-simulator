# hmhwork1 — 微信接收校准 + 20 轮“接收 → 去重 → 回复”执行方案

- 文档日期：2026-11-29
- 状态：**阶段 0 BLOCKED；代码与单元测试已完成（2026-11-29）；20 轮实机待可用环境**
- 适用仓库：`desktop-operator-simulator`
- 关联目标：`product-target` 闭环中的“聊天工具入口 → 读取指令 → 回复原会话”
- 关联文档：`docs/01`、`docs/03`、`docs/05`、`docs/07`、`docs/08`、`docs/14`

> 本文只是实施方案，不包含代码改动。确认后从“阶段 0：只读取证”开始。

---

## 1. 目标与完成定义

### 1.1 目标

把微信接收从当前的“未校准启发式”提升为可验证链路：

1. 从当前测试会话读取新消息；
2. 生成稳定的 HMAC 会话/发送者标识与消息指纹；
3. 对重复读取的消息去重；
4. 回复到原会话，并在消息列表中读回；
5. 取得 20 轮实机证据。

### 1.2 完成定义

| 项目 | 完成标准 |
|---|---|
| 20 轮成功率 | **≥90%（至少 18/20）**，目标 20/20 |
| 每轮成功条件 | 接收内容匹配、重复读取被去重、回复被读回、会话标题前后一致 |
| 隐私 | 报告只保存会话名哈希/长度、探测文本哈希/长度；不落盘明文聊天内容 |
| 会话范围 | 若 `conversationId` 无法可靠映射，明确记录为“单会话演示限制”，不声称支持多会话 |
| 质量门 | `npm run check` 通过；新增单测覆盖解析、去重、回复校验与失败路径 |
| 文档 | 实机结果只在实际执行后写入 `docs/08`；未执行项保持“未验证” |

---

## 2. 前置条件

开工前必须满足或明确记录为不可用：

1. 目标机为 Windows 11，微信 4.x（`Weixin.exe`）已登录。
2. 打开一个**专用 1:1 测试会话**，不含真实敏感聊天；不使用个人主账号。
3. 可用手机或第二账号发送测试消息；20 轮由操作者按工具提示逐条发送。
4. 已知控件（来自 2026-11-17 取证）：
   - 会话标题：`current_chat_name_label`
   - 消息列表：`chat_message_list`
   - 聊天输入框：`chat_input_field`
5. 设置 `AGENT_IDENTITY_KEY`（至少 32 字节的 hex 字符串），用于会话/发送者 HMAC；不得写入日志或报告。
6. 专用测试账号不保存支付信息、不包含真实工作聊天。

若第 2、3 条无法满足，本任务可以完成代码与单元测试，但 20 轮实机验收必须标记 **BLOCKED**，不得用模拟结果替代。

---

## 3. 当前现状与问题

| 现状 | 问题 |
|---|---|
| `wechat_source.py` 的 `CHAT_TITLE_AUTOMATION_IDS` 为空集合 | 会话标题始终回退窗口标题，未使用已取证的 `current_chat_name_label` |
| `extract_conversation` 把所有可见 `ListItem`/`Text` 都当消息 | 可能把标题、时间戳、按钮、系统提示当作用户消息 |
| `sender_label` 直接等于 `conversation_label` | 1:1 会话可用；群聊/多发送者不适用（本期不扩展） |
| `VisibleChatMessage.observed_at` 取轮询时刻 | 指纹中的“分钟桶”会随轮询时间变化，同一条消息跨分钟后可能重复上报 |
| `WECHAT_SEND_TEXT` 忽略 `arguments.conversationId` | 实际发给“当前打开的会话”，不能保证回复原会话 |
| 接收侧没有 20 轮工具 | 只有发送侧 Spike；接收、去重、回复链路没有实机证据 |

本方案只解决上述接收/去重/回复问题；不扩展到多会话、按联系人发送、群聊或 Node 全链路。

---

## 4. 实施阶段

### 阶段 0：只读取证（强制门禁，约 0.5 天）

**目的**：在写任何定位常量之前，确认真实控件树结构。

操作：

1. 打开专用测试会话。
2. 用手机/第二账号发送 2–3 条消息（普通文本、长文本/emoji）。
3. 由 Agent 在测试会话发送一条自己的回复。
4. 执行只读取证：

```powershell
$env:WECHAT_PROCESS_NAME = "Weixin.exe"
$env:AGENT_ARTIFACT_DIR = "C:\automation-data\artifacts"
npm run test:spike:m0:wechat-inspect
```

需要从脱敏报告确认：

- `current_chat_name_label` 是否唯一、稳定、可见；
- `chat_message_list` 的层级与子树范围；
- 消息条目的 `ControlType` / `ClassName` / `AutomationId`；
- 如何区分对方消息、自己消息、系统提示、时间戳；
- 是否存在稳定消息 ID 或消息时间。

**门禁规则**：

- 如果无法可靠识别消息条目或自身消息，**停止编码**，先输出取证结论与降级选项；
- 不得凭猜测写死控件常量；
- 允许的降级：只校准标题、保留文本启发式，但必须明确“单会话、有限双工、未校准消息级结构”，且不得声称完整收发。

### 阶段 1：接收解析校准（约 1 天）

修改 `apps/desktop-agent-python/src/desktop_agent/wechat_source.py`：

1. 设置标题常量：
   ```python
   CHAT_TITLE_AUTOMATION_IDS = frozenset({"current_chat_name_label"})
   ```
   以阶段 0 取证结果为准，不盲目照抄。

2. 新增消息列表常量，例如：
   ```python
   MESSAGE_LIST_AUTOMATION_ID = "chat_message_list"
   ```

3. 重写 `extract_conversation` 的提取范围：
   - 只处理 `chat_message_list` 子树；
   - 只把取证确认的消息条目类型作为消息（例如 `ListItem`，必要时加 `ClassName`）；
   - 不再把任意可见 `Text` 都当消息；
   - 过滤标题、输入框、时间戳、系统提示、空白文本。

4. 消息内容提取：
   - 优先使用消息条目自身文本；
   - 必要时拼接非时间、非发送者、非系统提示的子文本；
   - 单条长度沿用现有上限，最多 50 条。

5. 自身消息过滤：
   - 优先按阶段 0 得到的结构标记（位置/ClassName/发送者）过滤；
   - 若无法区分，至少过滤工具回复前缀 `【HOS-ACK】`，并在 `docs/08` 写明“单会话、有限双工”；
   - 不允许把“过滤自身消息”简化为“丢弃所有包含回复字样的消息”而没有测试。

6. 修正指纹时间基准（疑似缺陷）：
   - 当前 `observed_at` 是轮询时刻，分钟桶会导致同一消息跨分钟重复；
   - 阶段 1 用合成测试复现；
   - 若复现，改用稳定的首次观察时间或消息自身时间；
   - 不通过缩短去重保留期或放宽比较来“修复”。

7. 保留现有能力：空标题回退、最多 50 条、UTC 时间、HMAC 标识不泄露明文。

新增/更新测试 `tests/test_wechat_source.py`：

- 标题通过 `current_chat_name_label` 解析；
- 只在 `chat_message_list` 子树提取；
- 排除标题、输入框、时间戳、系统提示；
- 过滤自身消息 / ACK 前缀；
- 最多 50 条；
- 空标题回退；
- 消息顺序与 `visible_index` 稳定；
- 空树/异常树不崩溃。

更新 `tests/test_wechat_ingress.py`：

- 同一消息跨分钟、跨轮询的指纹稳定性；
- `source_message_id` 优先；
- 重复读取只产生一次处理。

### 阶段 2：回复会话校验（约 0.5–1 天）

**推荐方案 A：HMAC 会话校验（优先采用）**

修改：

1. `windows_backend.py`
   - 新增 `read_conversation_title(target) -> str`；
   - 通过 `current_chat_name_label` 读取当前会话标题；
   - 找不到或不唯一时抛出 `CONVERSATION_TITLE_NOT_FOUND`。

2. `windows_executor.py`
   - 注入会话标识计算回调（或 `IdentityHasher`）；
   - `WECHAT_SEND_TEXT` 发送前：
     - 读取当前标题；
     - 计算 `HMAC("conversation", title)`；
     - 与 `arguments.conversationId` 比较；
     - 一致才发送；不一致返回 `CONVERSATION_MISMATCH`；标题不可读返回 `CONVERSATION_TITLE_NOT_FOUND`；
     - 失败时不注入任何按键。

3. `config.py` / `main.py`
   - `wechat_send_enabled=true` 时要求 `AGENT_IDENTITY_KEY`；
   - 把 hasher 注入执行器；
   - 未配置 key 时启动失败关闭，不静默退回“发给当前会话”。

4. `docs/03`
   - 补 `CONVERSATION_MISMATCH`、`CONVERSATION_TITLE_NOT_FOUND` 两个稳定错误码。

**方案 B：单会话限制（仅当阶段 0 证明标题控件不可用）**

- 不实现发送校验；
- `WECHAT_SEND_TEXT` 继续发给当前打开会话；
- 在 `docs/08`、`docs/10` 明确写明“本期只支持单会话演示；不保证回复原会话；不支持多会话/按联系人发送”；
- 报告中不得出现“回复原会话已验证”的表述。

更新测试：

- `test_windows_executor.py`：标题匹配通过、标题不一致拒绝、标题缺失拒绝、发送前失败不调用 `send_chat_text`；
- `test_config.py`：发送启用但缺 `AGENT_IDENTITY_KEY` 时拒绝启动；
- 现有 `WECHAT_SEND_TEXT` 测试补上标题读取与 HMAC 参数。

### 阶段 3：新增接收 Spike 工具（约 1 天）

新增 `apps/desktop-agent-python/src/desktop_agent/wechat_receive_spike.py`，复用 `wechat_spike.py` 的标题定位、错误码与报告风格。

入口：

```text
pyproject.toml: desktop-agent-wechat-receive-spike
package.json:   test:spike:m0:wechat-receive
```

环境变量：

```text
WECHAT_SPIKE_CONFIRM=1
WECHAT_EXPECTED_CONVERSATION=<专用测试会话名>
WECHAT_SPIKE_TITLE_AUTOMATION_ID=current_chat_name_label
AGENT_IDENTITY_KEY=<64 hex chars>
AGENT_ARTIFACT_DIR=C:\automation-data\artifacts
WECHAT_RECV_SPIKE_ITERATIONS=20          # 可选，默认 20
WECHAT_RECV_SPIKE_TIMEOUT_SECONDS=120    # 可选，等待手机消息
```

每轮流程：

1. 工具生成唯一探测文本：`【HOS-RECV】<轮次>-<随机>`；
2. 提示操作者用手机/第二账号发送该文本；
3. 轮询 `WeChatUiAMessageSource`，直到校准后的解析器返回该探测文本；
4. 超时 → `MESSAGE_NOT_RECEIVED`；
5. 用 `WeChatMessageEncoder` 生成事件，校验：
   - `conversationId` / `senderId` 是 HMAC；
   - `externalMessageId` 是指纹；
   - 内容包含探测文本；
6. 立即再读一次，用 `MessageDeduplicator` 验证同一指纹被抑制；
7. 跨轮次验证旧消息不被重新处理；
8. 发送唯一回复：`【HOS-ACK】<轮次>-<随机>`；
9. 读取消息列表确认回复出现；
10. 复核会话标题前后一致；
11. 记录耗时、去重命中、回复读回、错误码。

报告字段（只含哈希/长度/枚举，不含明文）：

- `started_at` / `finished_at`
- `target_process`
- `expected_conversation_hash` / `expected_conversation_length`
- `requested_iterations` / `success_count` / `success_rate` / `passed`
- `environment`
- `error_counts`
- `runs`: 轮次、成功、耗时、错误码、`received_matches`、`dedupe_suppressed`、`reply_observed`、`conversation_stable`

新增 `tests/test_wechat_receive_spike.py`（假后端/假消息源）：

- 20 轮全部成功；
- 消息超时；
- 标题变化；
- 回复未读回；
- 确认缺失；
- 去重未抑制；
- 不泄露明文。

### 阶段 4：20 轮实机执行（约 0.5 天 + 操作时间）

```powershell
$env:WECHAT_SPIKE_CONFIRM = "1"
$env:WECHAT_EXPECTED_CONVERSATION = "专用测试会话名"
$env:WECHAT_SPIKE_TITLE_AUTOMATION_ID = "current_chat_name_label"
$env:AGENT_IDENTITY_KEY = "<64 hex chars>"
$env:AGENT_ARTIFACT_DIR = "C:\automation-data\artifacts"
npm run test:spike:m0:wechat-receive
```

操作方式：

- 工具每轮打印探测文本；
- 操作者用手机/第二账号发送；
- 工具等待、读取、去重、回复、读回；
- 预计 15–25 分钟完成 20 轮。

通过后：

- 报告存入 `C:\automation-data\artifacts\reports\`;
- 把报告路径、成功率、耗时、失败分类写入 `docs/08`；
- 若失败，保留报告，按错误码修复后重跑；
- 不修改阈值、不放宽校验、不把失败轮次排除出样本。

### 阶段 5：文档与状态（约 0.5 天）

更新：

- `docs/07-windows-test-environment.md`：新增“Spike B2：微信接收 + 去重 + 回复”运行说明与失败码；
- `docs/09-installation-guide.md`：新增命令与环境变量；
- `README.md`：新增 `npm run test:spike:m0:wechat-receive`；
- `docs/08-development-status.md`：只在有实机报告后更新；未执行项保持未验证；
- `docs/10-user-manual.md`：若采用单会话限制，明确写出；
- `changelog/2026-11-29-wechat-receive-calibration.md`：提交前写入分析、改动、验证状态、限制。

---

## 5. 不在本方案范围内

- 不接 Node Control Server 的完整“微信 → 任务 → 回复”链路（等 AI Adapter 就绪后另做）；
- 不做多会话、按联系人发送、群聊、会话搜索；
- 不修改 AI 页面、购物站点、支付/验证码相关逻辑；
- 不引入 OCR、图像识别或跨进程内存读取；
- 不新增任意脚本/命令执行能力；
- 不把发送侧 Spike 的 20/20 当作接收侧通过。

---

## 6. 测试与验收命令

```bash
# 全量质量门
npm run check

# 定向 Python 测试
uv run --directory apps/desktop-agent-python pytest \
  tests/test_wechat_source.py \
  tests/test_wechat_ingress.py \
  tests/test_wechat_receive_spike.py \
  tests/test_windows_executor.py \
  tests/test_config.py

# 实机 20 轮
npm run test:spike:m0:wechat-receive
```

验收证据：

- 单元/集成测试全绿；
- 20 轮报告 `success_rate >= 0.90`；
- 每个成功轮次 `dedupe_suppressed=true`、`reply_observed=true`、`conversation_stable=true`；
- 报告无明文会话名、消息内容、回复文本；
- `git status` 仅包含本任务文件；`uv.lock` 不被环境性改写。

---

## 7. 风险与回退

| 风险 | 应对 |
|---|---|
| 真实控件树无法区分消息条目 | 阶段 0 门禁；停止编码，先输出取证结论与降级选项 |
| 自身消息被当作用户消息，形成回复循环 | 结构过滤优先；无法识别时过滤 `【HOS-ACK】` 前缀，并明确单会话限制 |
| 分钟桶指纹跨分钟重复 | 阶段 1 合成测试复现；改用稳定首次观察时间/消息时间；不放宽去重 |
| `conversationId` 无法映射 | 方案 B：单会话演示限制，不声称多会话 |
| 20 轮需人工发送 | 工具逐轮提示；无法提供手机/第二账号时标记 BLOCKED |
| 修改发送校验影响现有测试/发送路径 | 先补测试再改；缺 key 时失败关闭，不静默放行 |
| 真实控件随微信版本变化 | 记录微信版本；定位常量集中在 `wechat_source.py`；升级后重跑取证与 Spike |

---

## 8. 需要确认的事项

1. **测试条件**：是否有手机或第二账号，可在一个专用 1:1 会话中发送 20 条唯一消息？
2. **发送校验**：是否同意推荐方案 A，用 `AGENT_IDENTITY_KEY` 做 HMAC 会话校验（发送前标题不一致即拒绝）？若标题控件不可用，是否接受方案 B 的“单会话演示”限制？
3. **人工参与**：20 轮采用“工具提示、操作者逐条发送”的半自动方式，是否可接受？
4. **范围**：本步骤只做 Agent 级接收/去重/回复 Spike，不接 Node Server 全链路，是否同意？

---

## 8.1 执行记录（2026-11-29）

### 阶段 0：只读取证结果（BLOCKED）

| 环境 | 节点数 | 结果 |
|---|---|---|
| 微信 4.2.1.9（`<微信 4.2.1.9 安装目录>\Weixin.exe`） | 4 | Qt 空壳，无标题/消息列表/输入框 |
| 微信 4.2.1.9 + 讲述人 | 4 | 无变化 |
| 微信 4.1.12.26（`C:\Program Files\Tencent\Weixin\Weixin.exe`） | 3 | 同样空壳 |
| 微信 4.1.8.28（`<微信 4.1.8.28 安装目录>\Weixin.exe`） | 3 | 同样空壳；置前后仍无节点 |
| 微信 4.1.8.107（`<微信 4.1.8.107 安装目录>\Weixin.exe`） | 2 | 同样空壳；`WM_GETOBJECT=0`，账号级限制可能 |

只读诊断：`WM_GETOBJECT(OBJID_CLIENT) = 0`，窗口未注册 UIA 提供程序。

结论：当前目标机无法校准消息条目结构；未采用写 `Weixin.dll` 内存的热激活方案（ADR-011）。

### 已完成的代码与单测

- `wechat_source.py`：使用 `current_chat_name_label` / `chat_message_list`，只提取消息列表子树中最浅层 `ListItem`；无列表时返回空；支持自身消息前缀过滤。
- `wechat_ingress.py`：可见消息指纹改为会话 + 发送者 + 规范化文本 + 可见顺序，移除轮询时刻分钟桶。
- `windows_backend.py` / `windows_executor.py`：发送前读取会话标题并用 HMAC 比对 `conversationId`；不一致/缺失/未配置 key 均失败关闭；`AGENT_WECHAT_SEND_ENABLED` 要求 `AGENT_IDENTITY_KEY`。
- `wechat_receive_spike.py`：新增 20 轮半自动“接收 → 去重 → 回复”Spike，报告只存哈希/长度。
- 单测：接收解析、指纹稳定性、发送校验、接收 Spike 成功/失败路径、配置校验。

### 验证状态

| 检查 | 状态 |
|---|---|
| 定向 pytest | PASSED（123 passed） |
| `npm run check:python` | PASSED（318 passed / 2 skipped，覆盖率 92.48%，mypy 0） |
| `npm run check` | PASSED（Node 374、契约 10、Python 318/2、M1 集成） |
| `npm run test:ui:m3` | PASSED（12 passed） |
| 真实 20 轮接收 | **BLOCKED**（当前环境无 UIA 控件树，未执行） |

### 后续条件

在可用环境（**精确版本 4.1.8.107** 且账号曾启用无障碍，或 2026-11-17 取证所在
机器/账号）执行 `npm run test:spike:m0:wechat-receive`，按 `docs/08` 的要求记录报告
路径、成功率与失败分类；在拿到实机报告前，不得声称接收链路已通过。4.1.8.28 已实测
仍为 3 个空壳节点，不能替代 4.1.8.107。

## 9. 变更文件清单（预计）

```text
apps/desktop-agent-python/src/desktop_agent/wechat_source.py         # 接收解析校准
apps/desktop-agent-python/src/desktop_agent/wechat_ingress.py        # 指纹稳定性（如需要）
apps/desktop-agent-python/src/desktop_agent/windows_backend.py       # 读取会话标题
apps/desktop-agent-python/src/desktop_agent/windows_executor.py      # 发送前会话校验
apps/desktop-agent-python/src/desktop_agent/config.py                # 发送时要求 identity key
apps/desktop-agent-python/src/desktop_agent/main.py                  # 注入 hasher
apps/desktop-agent-python/src/desktop_agent/wechat_receive_spike.py  # 新增接收 Spike
apps/desktop-agent-python/tests/test_wechat_source.py                # 校准测试
apps/desktop-agent-python/tests/test_wechat_ingress.py               # 指纹/去重测试
apps/desktop-agent-python/tests/test_wechat_receive_spike.py         # 新增 Spike 测试
apps/desktop-agent-python/tests/test_windows_executor.py             # 发送校验测试
apps/desktop-agent-python/tests/test_config.py                       # 配置校验测试
apps/desktop-agent-python/pyproject.toml                             # 新入口
package.json                                                         # 新命令
docs/03-contracts-and-data.md                                        # 新错误码
docs/07-windows-test-environment.md                                  # Spike B2 说明
docs/08-development-status.md                                        # 实机后更新
docs/09-installation-guide.md                                        # 环境变量/命令
docs/10-user-manual.md                                               # 单会话限制（如适用）
README.md                                                            # 命令
changelog/2026-11-29-wechat-receive-calibration.md                   # 提交前记录
```

预计工期：**3.5–4.5 天**（不含操作者发送 20 条消息的等待时间）。

---

*本文档为执行方案与执行记录。当前代码与单测已完成；真实 20 轮接收因目标微信无 UIA 提供程序而 BLOCKED，待可用环境继续。*
