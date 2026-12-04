# 接入腾讯云 Token Plan API 与本地 `.env` 自动加载

## 元信息

- 日期：2026-12-04
- 状态：已完成（真实 Token Plan `hy4-flash` 文本与视觉实时冒烟通过；真实微信窗口实测 NOT_EXECUTED）
- 环境：Windows 11 Home build 26200；Node v24.20.0；Python 3.11.9（uv）

## 目标

- 核对导师提供的腾讯云 TokenHub / Token Plan 密钥与端点，排查本机代理问题，使 Control Server 的决策层（`LLM_*`）与多模态视觉接收（`VISION_*`）可直接复用该额度并完成真实 API 实时验证。

## 上下文与证据

- 导师资料 `腾讯云psw.txt` 含三类密钥：`Token Plan密钥`（`sk-tp-...`）与标准 TokenHub 密钥（`thcli-key`、`toTokenKey`）。
- 实测结果：`sk-tp-...` 必须请求 **`https://tokenhub.tencentmaas.com/plan/v3`**（请求 `/v1` 返回 `401002`）；在 `/plan/v3` 上 **`hy4-flash`** 同时支持文本与多模态 `image_url`（`hy3`/`hy4` 仅文本可用或视觉超时，`hy-vision-2.0-instruct`/`glm-5.3`/`kimi-k3` 返回 `403002`）。
- 本机因设置 `NODE_USE_ENV_PROXY=1` 与 `HTTPS_PROXY`，未在 `NO_PROXY` 中豁免 `tokenhub.tencentmaas.com` 时，Node `fetch` 与 Python `urllib` 均在 TLS 握手阶段失败。

## 分析与决策

- **宿主机代理修复**：将 `tokenhub.tencentmaas.com` 追加到 Windows 用户环境变量 `NO_PROXY`，确保 Node `fetch` 直连 TokenHub。
- **零依赖 `.env` 加载与测试隔离**：利用 Node 24 内置 `process.loadEnvFile` 在 `apps/control-server/src/server.ts` 启动时读取根目录 `.env`（`.gitignore` 已忽略）；跨进程集成测试设置 `HOS_DISABLE_DOTENV=1`，防止受本机 `.env` 影响；新增 `.env.example` 作为无密钥配置模板。

## 文件变更

- `.env.example`（新）：记录腾讯云 Token Plan（`/plan/v3` + `hy4-flash`）与 `NO_PROXY` 说明模板。
- `apps/control-server/src/server.ts`：启动时自动加载根目录 `.env`（受 `HOS_DISABLE_DOTENV=1` 开关控制）。
- `tests/integration/m1-agent-reconnect.mjs`、`tests/integration/visual-wechat-receive.mjs`：注入 `HOS_DISABLE_DOTENV=1` 隔离本机 `.env`。
- `docs/08-development-status.md`、`README.md`、`changelog/README.md`、`changelog/2026-12-04-token-plan-api-integration.md`：记录实测结论与用法。
- 本机 gitignored 文件：生成 `.env`（含本地 Token Plan 配置，未提交）并更新用户级 `NO_PROXY`。

## 验证

| 命令或检查 | 状态 | 结果 |
|---|---|---|
| 真实 Token Plan `hy4-flash` + `OpenAiLlmDecisionAdapter` | PASSED | 2,806 ms 返回 `MOUSE_CLICK` 并通过 `validateProposal`（prompt 252 / completion 353 tokens） |
| 真实 Token Plan `hy4-flash` + Control Server `.env` 自动加载 + Python `ControlServerVisualExtractor` | PASSED | 对合成中文气泡图准确返回 `peer` 与 `self` 气泡 |
| `UV_FROZEN=1 npm run check` | PASSED | 全仓库 Node/Python 格式、类型、单测与 M1 集成通过 |
| `npm run test:integration:m2:visual-wechat` | PASSED | 跨进程视觉集成通过（与本机 `.env` 隔离） |
| `git diff --check` | PASSED | 无空白错误；`.env` 经 `git check-ignore -v .env` 确认已忽略 |
| 真实微信窗口视觉采集（`test:spike:m0:wechat-visual-inspect` / `receive`） | NOT_EXECUTED | 仍待操作者打开专测单聊窗口后实测 |

## 风险与限制

- 实时冒烟使用的是合成 UI 树与 Pillow 合成聊天气泡图，不替代真实微信窗口截图与真实购物站点实测。
- 宿主机其它正在运行但尚未重启的旧进程需新开终端才能自动继承更新后的用户级 `NO_PROXY`。

## 最终结果

- Control Server 已通过本机 `.env` 默认打通腾讯云 Token Plan `hy4-flash` 文本决策与多模态视觉提取，可随时在打开专测微信窗口后直接运行 `npm run test:spike:m0:wechat-visual-inspect` 与 `npm run test:spike:m0:wechat-visual-receive`。
