# M1 两小时持续连接稳定性通过

## 元信息

- 日期：2026-11-29 启动，2026-11-30 完成
- 状态：已完成
- 环境：Windows 11 build 26200；Node 24.18；Python 3.11.17（uv）；本机 Windows 主机

## 目标

- 执行 M1 退出标准中的 Agent 两小时持续连接验证，确认注册、心跳、服务重启重连、
  紧急停止状态转换后连接仍稳定。

## 上下文与证据

- 命令：`UV_FROZEN=1 npm run test:stability:m1`
- 实际脚本：`node tests/integration/m1-agent-reconnect.mjs --agent=python --duration-ms=7200000`
- 启动：2026-11-29T23:44:24+08:00
- 日志：`data/artifacts/m1-stability-20261129.log`
- 开始时间戳：`data/artifacts/m1-stability-20261129.started`
- 最终输出：

```json
{"agentId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","agentKind":"python",
 "firstSeenAt":"2026-11-29T15:44:27.054Z","reconnectedAt":"2026-11-29T15:44:28.800Z",
 "pausedAt":"2026-11-29T15:44:29.814Z","stabilityDurationMs":7200000,"result":"passed"}
```

## 分析与决策

- `UV_FROZEN=1` 用于避免本机 uv 0.12.24 在启动 Agent 时改写仓库 `uv.lock`；
  测试后确认 `uv.lock` 无 diff。
- 该测试使用真实 Node Control Server 与真实 Python Agent 进程，但 Agent 使用占位
  执行器，不涉及真实 Windows UI/微信。因此它证明 M1 的连接/重连/急停状态链路，
  不能替代 M4 的真实执行器两秒急停释放验证。

## 文件变更

- `docs/08-development-status.md`：M1 标记两小时稳定性与重连已通过；M1 剩余项
  收窄为“真实执行器两秒急停未验证”；当前验收范围补记。
- `README.md`：在稳定性命令旁补记 2026-11-30 通过。
- `changelog/2026-11-30-m1-two-hour-stability.md`：本记录。

## 验证

| 命令或检查 | 状态 | 结果 |
|---|---|---|
| `UV_FROZEN=1 npm run test:stability:m1` | PASSED | `stabilityDurationMs=7200000`，`result="passed"` |
| 连接时间线 | PASSED | firstSeen → 重连 → 急停 `PAUSED` → 持续 2 小时 |
| `uv.lock` 未改写 | PASSED | `git diff` 无输出 |
| 真实 Windows 执行器两秒急停 | NOT_EXECUTED | 属 M4 真实执行器验收，未在本测试覆盖 |

## 风险与限制

- 测试运行在开发 Windows 主机，不是独立专用测试机；只验证进程/协议稳定性。
- 未覆盖真实桌面 UI、微信、AI 页面、购物站点；未覆盖八小时稳定性。
- 结果依赖机器未休眠；本次测试完整跑满 7,200,000 ms，未出现提前退出。

## 最终结果

- M1 两小时持续连接验证通过，注册/服务重启重连/急停 `PAUSED` 均正常。
- M1 剩余验收仅剩“真实 Windows 执行器两秒急停释放”未实测；该能力需在 M4 真实
  执行器环境中单独验证。
