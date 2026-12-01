# 合并阶段报告、归档原始方案并同步状态文档

## 元信息

- 日期：2026-12-01
- 状态：已完成（文档整理）
- 环境：Windows 11 build 26200；Node 24.18；Python 3.11.17（uv）

## 目标

- 把根目录下的四份报告/方案合并为一份可读的阶段进度总结。
- 保留原始报告的完整细节，同时避免仓库根目录长期堆积临时文档。
- 把 2026-12-01 的微信 4.2.1.11 UIA 取证结论同步到 `docs/08`。
- 修正 `docs/08` 中 318/319 测试数与“通用启发式”旧表述。

## 上下文与证据

- 根目录原有 `reportNow.md`、`testNow.md`、`hmhwork1.md`、`hmhwork2.md`，
  均为未跟踪文件，内容分别覆盖现状、测试基线、微信接收方案和 AI 页面方案。
- `docs/08-development-status.md` 是仓库唯一的事实状态文档，不能再用新文档形成
  第二份互相冲突的状态源。
- 2026-12-01 对微信 4.2.1.11 的只读取证：3 个 Qt 空壳节点，
  `WM_GETOBJECT(OBJID_CLIENT)=0`；报告位于
  `data/artifacts/wechat-uia-20261201/reports/wechat-uia-20261201-135643107534.json`。
- 2026-11-30 全量质量门已通过：Node 418、契约 10、Python 319/2、UI 12。

## 分析与决策

- 新建 `docs/15-progress-report.md`，定位为**派生总结快照**，不替代规范文档；
  事实状态仍以 `docs/08` 为准。
- 四份原始文档移入 `docs/records/`，按日期和主题命名，保留原始细节与历史数字；
  归档时将个人目录和本机安装路径替换为环境变量或占位符。
- 不把汇总文档放进 `changelog/`（提交记录）、`data/`（运行产物）或仓库根目录
  （入口文件区域）。
- `docs/08` 改写为当前事实：微信 4.2.1.11 同样无 UIA provider；Python 测试数统一为
  319；接收解析描述改为严格 `chat_message_list`/`ListItem`，不再称“通用启发式”。
- `README.md` 补充 `docs/14`、`docs/15` 与归档目录入口。

## 文件变更

- `docs/15-progress-report.md`（新）：阶段进度、证据、里程碑、阻塞和答辩口径汇总。
- `docs/records/2026-11-28-reportNow.md`（移动）：原 `reportNow.md`。
- `docs/records/2026-11-29-testNow.md`（移动）：原 `testNow.md`。
- `docs/records/2026-11-29-hmhwork1-wechat-receive.md`（移动）：原 `hmhwork1.md`。
- `docs/records/2026-11-30-hmhwork2-ai-page.md`（移动）：原 `hmhwork2.md`。
- `docs/08-development-status.md`：日期、4.2.1.11 取证、319 测试数、接收解析表述。
- `README.md`：文档索引补 `docs/14`、`docs/15` 和 `docs/records/`。
- `changelog/2026-11-29-policy-gap-and-docs-alignment.md`、
  `changelog/2026-11-30-ai-page-playwright-adapter.md`：更新归档后的引用路径。
- `docs/records/2026-11-28-reportNow.md`、`docs/records/2026-11-29-testNow.md`：
  更新自引用路径。
- `changelog/README.md`：补近期记录索引。
- `changelog/2026-12-01-progress-report-consolidation.md`（新）：本记录。

## 验证

| 命令或检查 | 状态 | 结果 |
|---|---|---|
| `git diff --check` | PASSED | 已跟踪文件无空白错误 |
| 新文档行尾空白检查 | PASSED | `docs/15`、本 changelog、`docs/records/` 无行尾空白 |
| Markdown 相对链接检查 | PASSED | 新增/修改文档中的本地链接均指向存在文件 |
| `UV_FROZEN=1 npm run check` | PASSED | 2026-11-30 复跑：Node 418、契约 10、Python 319/2、M1 集成 |
| `npm run test:ui:m3` | PASSED | 2026-11-30 复跑：12/12 |
| 代码行为测试 | NOT_EXECUTED | 本任务仅整理文档，未修改产品代码 |

## 风险与限制

- `docs/15` 是日期快照，后续能力或测试数字变化后会过期；必须同步更新 `docs/08`。
- 归档的 `reportNow` / `testNow` 保留当时数字，可能与当前状态不一致，已在
  `docs/15` 中标注为历史快照。
- 本次未把 `data/` 下的报告纳入 Git；证据仍为本地运行产物。

## 最终结果

- 根目录四份报告/方案已合并为 `docs/15-progress-report.md`，原始文档归档到
  `docs/records/`。
- `docs/08` 已同步 2026-12-01 微信 4.2.1.11 取证结论和当前测试数。
- `README` 与 changelog 索引已补充入口。
- 当前工作区仍包含未提交的微信接收、AI 页面、策略修复、M1 和文档改动；提交前需
  按仓库规范复核并统一提交。
