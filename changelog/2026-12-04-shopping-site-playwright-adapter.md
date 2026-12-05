# 购物站点 Playwright 接入（苏宁易购）、离线夹具与跨进程视觉微信购物闭环

## 元信息

- 日期：2026-12-04 ～ 2026-12-05
- 状态：已完成（代码、单测、离线夹具 20/20、跨进程视觉微信购物闭环、苏宁易购真站 20/20 查询及真实微信 4.x→苏宁搜货自动回发实机全部通过；100 条候选人工逐条语义核对仍待补全）
- 环境：Windows 11 build 26300；Node `v24.20.0`；Playwright `1.63.0`（Chromium）；Python `3.11.9`

## 目标

- 按 M3 确定性主路径落地真实购物站点 Playwright `ProductSearchAdapter`、可插拔站点配置、离线测试夹具、20 轮查询 Spike 与跨进程视觉微信购物闭环集成测试，并取得真实购物站点 20 轮查询通过证据。

## 上下文与证据

- 实机探活候选站点（绕过宿主机本地代理 `127.0.0.1:7890` 后）：
  - `search.jd.com` 强制跳转 `passport.jd.com` 登录页；`search.smzdm.com` 返回空页面（HTTP 202）。
  - `search.suning.com`（苏宁易购）与 `search.dangdang.com`（当当网）均免登录返回 HTTP 200 与完整商品列表 DOM；苏宁商品卡片包含稳定 `#searchKeywords`/`#searchSubmit`/`#product-list li.item-wrap`、规范 `https://product.suning.com/...` 链接、价格/店铺/评价数（无星级评分，对应 `rating: null`，自然覆盖 AT-06）。
- 实机联调发现：
  1. 宿主机开启 `HTTP_PROXY=http://127.0.0.1:7890` 时 Chromium 访问国内电商会触发 `ERR_CONNECTION_CLOSED`，默认通过 `--proxy-server=direct:// --proxy-bypass-list=*`（`SHOPPING_BYPASS_PROXY=true`）可稳定直连。
  2. 苏宁 `.price-box .def-price` 节点随初始 HTML 存在但文本由异步 JS 填充；初次 20 轮测试中第 18 轮因空价格节点提前结束等待而报 `SITE_LAYOUT_CHANGED`（19/20）。改为等待前 5 张卡片至少 1 个合法数字价格文本渲染后再滚动触发懒加载，复测达成 `20/20` 且每轮稳定提取 `30` 条完整候选。

## 分析与决策

1. **采用确定性 Playwright 购物 Adapter 作为 M3 主路径（保留方案 B 决策循环接缝）**：
   - 新增 `shopping-site-profile.ts`（`ShoppingSiteProfile`、`normalizeRawShoppingCard`、`parseShoppingPrice`、`normalizeProductUrl`、`parseShoppingRating`），以苏宁易购（`suning`）为首期冻结站点并隔离选择器与字段归一化。
   - 新增纯定位器驱动 `PlaywrightShoppingPageDriver`（不使用 `page.evaluate`，保证单测与 v8 覆盖率），默认 `SHOPPING_HEADLESS=true` 避免遮挡微信视觉截图，支持 `SHOPPING_HEADLESS=false` 固定窗口位置供演示。
   - 遇 `.no-result-tips` 空结果提示返回空候选列表（由 `rankProducts` 报 `NO_PRODUCTS_IN_BUDGET`，避免推荐无关兜底商品）；遇登录/验证码页面 fail-closed 映射为 `LOGIN_REQUIRED` / `CAPTCHA_REQUIRED`。
2. **离线夹具与端到端回归隔离**：
   - 新增 `tests/fixtures/shopping-page-fixture.html`（红幅标注“测试夹具 · 非真实购物站点”，涵盖 6 类目 36 件商品与 `?blocking=login|captcha`）、`shopping-site-spike.mjs`（支持 `SHOPPING_FIXTURE=1` 与 `suning` 真站模式，并导出 100 条候选结构审计）及 `visual-wechat-shopping-closed-loop.mjs`（Mock 视觉服务端 + 真实 Control Server + 真实 Python Agent 视觉收发）。

## 文件变更

- `apps/control-server/src/adapters/product-search-adapter.ts`：新增可选 `close?()` 生命周期方法。
- `apps/control-server/src/adapters/shopping-site-profile.ts`、`test/shopping-site-profile.test.ts`：站点 Profile 注册表、URL/价格/评分/标题规范化与单测。
- `apps/control-server/src/adapters/shopping-page-driver.ts`、`test/shopping-page-driver.test.ts`：Playwright 购物页面定位器驱动（代理旁路、价格文本渲染等待、滚动懒加载、空结果与阻断检测）与单测。
- `apps/control-server/src/adapters/shopping-playwright-adapter.ts`、`test/shopping-playwright-adapter.test.ts`：序列化请求控制、候选去重归一化与单测。
- `apps/control-server/src/adapters/shopping-adapter-factory.ts`、`test/shopping-adapter-factory.test.ts`：配置驱动适配器工厂与单测。
- `apps/control-server/src/config.ts`、`src/server.ts`、`test/config.test.ts`、`.env.example`：`SHOPPING_*` 配置校验、启动注入、优雅关闭与模板说明。
- `apps/control-server/src/application/assistant-workflow.ts`、`src/domain/product-search-command.ts`、`test/product-search-command.test.ts`：补齐消息去重/忽略/建单无明文结构化日志，放宽中文自然检索词（`搜索一下...`、`给我N款/N个推荐的结果`）。
- `apps/desktop-agent-python/src/desktop_agent/wechat_visual_source.py`、`wechat_ingress.py`、`main.py`、`tests/test_wechat_visual_source.py`：修复宽气泡误触发水平分隔线裁切、Agent 重启后 `visual-seq-*` 跨进程指纹碰撞导致被判 `DUPLICATE`、补齐启动/基线/异常错误码日志与 Windows `Ctrl+C`/禁用控制台 QuickEdit 冻结保护。
- `tests/fixtures/shopping-page-fixture.html`、`tests/integration/shopping-site-spike.mjs`、`tests/integration/visual-wechat-shopping-closed-loop.mjs`、`package.json`：离线购物夹具、20 轮查询 Spike（`test:spike:m3:shopping`）与跨进程视觉微信购物闭环测试（`test:integration:m3:visual-shopping-closed-loop`）。
- `docs/08-development-status.md`、`changelog/README.md`、`changelog/2026-12-04-shopping-site-playwright-adapter.md`：更新事实状态与工作记录。

## 验证

| 命令或检查 | 状态 | 结果 |
|---|---|---|
| `npm run check`（`UV_FROZEN=1`） | PASSED | Node 格式/ESLint/TS/构建全绿；`@hos/control-server` 38 文件 **494 通过**（覆盖率 93.08% / 分支 88.35% / 函数 90.20%）；`@hos/contracts` 10 通过；Python ruff/mypy/pytest **351 通过 / 2 跳过**（覆盖率 90.71%）；M1 跨进程集成通过 |
| `npm run test:ui:m3` | PASSED | 管理台 Playwright **12/12** 通过 |
| `SHOPPING_FIXTURE=1 npm run test:spike:m3:shopping` | PASSED | 离线夹具 20 轮 **20/20（100%）** 通过，P95 `862 ms`，0 预算越界 |
| `npm run test:integration:m3:visual-shopping-closed-loop` | PASSED | 跨进程“视觉接收 `#助手 搜索...` → Playwright 检索夹具 → 预算排序 → 视觉核验标题并回发微信”通过（`state: "SUCCEEDED"`、`productsReturned: 3`、`repliesSent: 1`） |
| `SHOPPING_SITE=suning ALLOWED_SHOPPING_DOMAINS=suning.com npm run test:spike:m3:shopping` | PASSED | 苏宁易购真站 20 轮 **20/20（100%）** 通过，`errorCounts: {}`、均值 `3,291 ms`、P50 `3,098 ms`、P95 `4,257 ms`、0 预算越界、100 条抽样候选结构 100/100 合法（报告 `data/artifacts/reports/shopping-site-spike-20261204-133122.819Z.json`） |
| 手机微信 → 真机苏宁搜货 → 自动回发微信（2026-12-05） | PASSED | 真实微信 4.x 视觉接收并自动发回 3 款苏宁真品推荐（任务 `665E2BFB` 蓝牙耳机、`5FA66202` 无线鼠标均 `SUCCEEDED`，链接均为真实 `https://product.suning.com/...` 且本机直连验证 HTTP `200`） |
| `git diff --check` | PASSED | 无空白或行尾问题 |

## 问题与处理

- **现象**：首次真站 20 轮 Spike 第 18 轮 `蓝牙音箱` 耗时 `1,382 ms` 失败并报 `SITE_LAYOUT_CHANGED`（诊断 `cardCount: 30`）。
- **根因**：苏宁 `.price-box .def-price` DOM 元素先渲染为空文本，价格由异步 XHR 填充；仅检测元素 `count() > 0` 会抢跑进入提取阶段。
- **处理**：改为检测前 5 张卡片至少 1 个包含合法数字价格（`parseShoppingPrice` 非空）后再触发滚动懒加载；同时为临时目录清理增加 Windows `EBUSY` 重试。
- **结果**：复测苏宁真站 **20/20（100%）通过**，每轮稳定提取 `30` 条有效候选。

## 风险与限制

- 100 条真站抽样候选已导出并通过全部结构字段校验（`structurallyValidCount: 100`），语义层逐条人工标注核对仍待补全。
- 登录/验证码转 `WAITING_FOR_HUMAN` 后的真实人工接管续跑仍待实机演练；运行微信视觉闭环时需确保仅保留一个 `Weixin.exe` 顶层窗口（多开弹窗或内置浏览器会触发安全检查 `MULTIPLE_TARGET_WINDOWS`），且系统代理需对 `*.suning.com` 设为直连以免手动点开链接时被本地代理重置。
- 未来若苏宁变更搜索页 DOM 选择器或增强风控，需更新 `SUNING_PROFILE` 或补充第二个已探活的免登录备用站点（如当当网 `search.dangdang.com`）。

## 最终结果

- 已完成 M3 确定性购物站点 Playwright 适配层、离线夹具、跨进程视觉微信购物闭环、苏宁易购真站 20/20（100%）实机查询及真实微信 4.x→苏宁搜货自动回发实机闭环，准备随本次提交推送至 `origin/main`。
