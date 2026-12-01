# 修复观察动作策略缺口并统一过期文档表述

## 元信息

- 日期：2026-11-29
- 状态：已完成
- 环境：Windows 11 build 26200；Python 3.11.17（uv）；Node 24 / npm 11

## 目标

- P0-2：把 `DESKTOP_INSPECT_TREE` 加入 Agent 动作白名单，消除决策循环真实观察在
  Agent 策略层被 `POLICY_DENIED` 的阻断点，并补策略单测。
- P0-3：统一 README、`docs/08`、`docs/10`、`docs/12` 中与当前实现不符的过期表述。

## 上下文与证据

- `docs/records/2026-11-29-testNow.md` 的定向检查记录：修复前 `observation_action_in_allowlist=False`、
  `policy_verdict=POLICY_DENIED`；`policy.py` 的 `ALL_DESKTOP_ACTIONS` 缺少
  `DESKTOP_INSPECT_TREE`，而 `protocol.py` 与执行器已支持该动作。
- 文档检索发现：
  - `README.md` 写“决策层目前尚未实现（无 LLM 客户端、无决策循环）”；
  - `docs/12` 写“M6 尚未实现：无 LLM 客户端、无决策循环、无 verifier、无轨迹回放”；
  - `docs/10` 写“`问AI` 后的冒号可省略”，与解析器要求冒号不符；
  - `docs/10` 写“决策层未实现时返回 `DECISION_NOT_CONFIGURED`（M6 完成后生效）”；
  - `docs/08` 的 Python 质量门仍记录 244 通过 / 92.60%。

## 分析与决策

- `DESKTOP_INSPECT_TREE` 是只读、仍受 `AGENT_ALLOWED_PROCESSES` 约束的观察动作；
  将其加入 `ALL_DESKTOP_ACTIONS` 不扩大输入能力，只是让默认策略与执行器能力一致。
- 补一个直接构造 `DesktopInspectTreePayload` 的策略测试，断言
  `AgentCommandPolicy().evaluate(...) is None`，并覆盖 `parse_allowed_actions` 选择。
- 文档统一为“决策层跨平台切片已实现、默认关闭、真实桌面/模型链路未验证”，不改变
  任何安全边界或运行时行为。

## 文件变更

- `apps/desktop-agent-python/src/desktop_agent/policy.py`：加入 `DESKTOP_INSPECT_TREE`。
- `apps/desktop-agent-python/tests/test_policy.py`：观察动作白名单与策略放行测试。
- `README.md`：M6 状态改为“切片已实现、默认关闭、真实链路未验证”。
- `docs/12-demo-script.md`：Q&A 与“真实环境未完成项”同步 M6 事实状态。
- `docs/10-user-manual.md`：`问AI` 冒号要求；决策轨迹 API 与 UI 区分；
  `DECISION_NOT_CONFIGURED` 改为“未配置适配器时失败关闭”。
- `docs/08-development-status.md`：Python 质量门更新为 319 通过 / 2 跳过、92.48%；
  补 `DESKTOP_INSPECT_TREE` 白名单修复条目。
- `docs/records/2026-11-28-reportNow.md` / `docs/records/2026-11-29-testNow.md`：在历史发现处标注“2026-11-29 已修复”。

## 验证

| 命令或检查 | 状态 | 结果 |
|---|---|---|
| `npm run check` | PASSED | Node 374、契约 10、Python 319 passed / 2 skipped、M1 集成 passed |
| Python 覆盖率 | PASSED | 92.48%（门槛 90%） |
| `mypy src tests` | PASSED | 0 错误 |
| `npm run test:ui:m3` | PASSED | 12 passed |
| `git diff --check` | PASSED | 无空白错误 |
| 真实 `DESKTOP_INSPECT_TREE` 采集 | NOT_EXECUTED | 需可用 Windows 目标应用；本次只验证策略放行 |

## 风险与限制

- 本次只证明策略层不再拒绝观察命令；真实 UIA 采集、节点预算与超时行为仍未实机验证。
- 文档修正只影响说明文字，不改变运行时行为。
- 当前微信接收 20 轮仍因目标微信无 UIA 提供程序而 BLOCKED，与本任务无关。

## 最终结果

- Agent 默认策略与 `AGENT_ALLOWED_ACTIONS` 现在都接受 `DESKTOP_INSPECT_TREE`；
  决策循环真实观察的策略阻断已消除。
- 过期文档已统一到当前事实状态；全门与 UI 测试通过。
- 下一步：在可用 Windows 目标上验证真实观察采集；微信接收等待 4.1.8.107 或
  2026-11-17 机器/账号。
