# 实现与验证

## 2026-12-11 独立伴侣插件 `0.1.0` 落地（方案甲完成）

基于本机实测的 `@lmmslab/harness@0.87.0` 源码协议与 DSH `0.2.3-alpha.4` 公开扩展接缝，
完成独立插件 `@miorin/dsh-the-harness@0.1.0`（刻意不纳入任何 Atlas / 模块化改良计划聚合包，
与独立安装或运行时 Atlas 内的 `@miorin/dsh-acp-agents` 经 Cordis 根服务动态协同）：

### 上游与宿主实测事实

1. **`@lmmslab/harness@0.87.0` 协议面**：核心包未自带原生 `harness acp` 服务端命令，
   暴露 `harness run rpc`（stdin/stdout JSONL）与 `$HARNESS_DATA/host/host.json`（默认 `~/.harness/host/host.json`）
   的 Session Host HTTP/SSE API（`GET /api/host`、`/api/sessions`、`/api/events`、`/api/stream`、
   `/api/libraries`、`/api/library` 与 `POST /api/conversations/*`），并在 `runtime/reactive/tree.py` 通
   过 `spans.note("reflexes", nodes=...)` 与 `REFLEX_ACTED` / `REFLEX_FAILED` 记录行为树状态。
2. **DSH `0.2.3-alpha.4` 右侧栏挂载范围**：
   `RightbarRoot` 仅在 `activePanelId === null`（原生对话视图）显示 `sidebar.right.pane.tab`；
   切入 `acp-sessions` 时原生右侧栏隐藏。

### 模块交付清单

- `src/lib/protocol.ts`：纯 TypeScript 线协议契约，零运行时外部依赖。
- `src/lib/settings-store.ts`：`the_harness_settings` storage domain 持久化、严格原子校验、重置与自动裁剪。
- `src/lib/harness-adapter.ts`：单点隔离上游版本的 CLI / Session Host HTTP+SSE / 离线 `$HARNESS_HOME/libraries` 适配器，
  强制仅允许本机回环 HTTP 地址（防御 `host.json` SSRF），支持 404/版本漂移渐进降级，永不静默拉起或强杀守护进程。
- `src/lib/tree-inspector.ts`：统一解析 `harness` 实时 `reflexes` 摘要、
  工作区 `tree/*.json` + `SKILL.md` CDL 与 `decision-trace.jsonl`，
  实现零副作用 0-Token 干跑求值及受工作区目录边界保护的人工候选晋升/归档。
- `src/lib/acp-bridge.ts`（构建产物 `lib/acp-bridge.js`）：零依赖内置 ACP v1 stdio 桥接器，支持 `initialize`、
  `session/new`、`session/load`（跳过历史重放）、`session/prompt`、`session/set_config_option`、
  `session/request_permission` ↔ `/api/conversations/confirm`、`x-harness/reflexes` 扩展帧透传、
  空闲态主动唤醒轮次以及 `teardownMode: 'detach'` `stdin` EOF 断开不关闭外部会话。
- `src/lib/companion-bridge.ts` 与 `src/lib/routes.ts`：
  Host 侧 `acpSessions` 动态伴侣桥接（内存扩展帧缓存 + 分离态 Session Host SSE 自主唤醒入账 `kind: 'wake'`）
  及鉴权 `/api/the-harness/{settings,status,inspector,dry-run,governance,events}` 路由。
- `src/host/index.ts`、`src/client/{index.tsx,inspector.tsx,settings.tsx,locales.ts,styles.ts}`：
  共享四段式行为树检查台，同时挂接原生右侧栏标签页（`sidebar.right.pane.tab`）与 `acpActiveSession` 门
  控的 `acp-sessions` 伴侣抽屉（`shell.overlay`，在非 Harness profile 下返回 `null`），
  配套 `@miorin/dsh-plugin-knobs-ui` 详情页设置与完整 8 语词条。

### 已执行验证

- `pnpm --dir plugins/dsh-the-harness run test`：12/12 单测与集成测试全部通过，包含：
  - `fixtures/fake-host-http.mts` 零端口内存流模拟测试（在严格无网络沙箱下确定性通过）；
  - 本机实机 `harness 0.87.0` 只读 CLI 冒烟（`harness --version` 与 `harness library ls --json`）；
  - **跨包真实联调**：`@miorin/dsh-acp-agents` `AcpSessionManager` + `lib/acp-bridge.js` + `HarnessCompanionBridge`
    跑通真实多轮 `prompt`、`x-harness/reflexes` 内存透传（0 条目污染）、`teardownMode: 'detach'` 断开不关守护进程，
    以及后台 SSE 自主唤醒自动写入 `kind: 'wake'`（`source: 'the-harness:bt'`）轮次；
  - `client.js` 编译产物在 React 19 `react-test-renderer` 下验证详情页设置、原生右侧栏与 `acpActiveSession` 显隐门控。
- `pnpm --dir plugins/dsh-the-harness run typecheck`、
  `pnpm --dir plugins/dsh-the-harness exec node scripts/build.mjs --check`、
  `scripts/sync-types.mjs --check`（匹配 `DSH 0.2.3-alpha.4 / cordis 4.2.0-alpha.3`）全部通过。
- `node tools/new-dsh-plugin/cli.mts --check plugins/dsh-the-harness`（`skeleton is complete`）、
  `node tools/dsh-plugin-ts/sync-template.mts --check plugins/dsh-the-harness`（`0 issues`）、
  `node tools/dsh-plugin-ts/check-inject.mts --strict plugins/dsh-the-harness`（`0 issues`）、
  `npm pack --dry-run --json ./plugins/dsh-the-harness`、`docs/scripts/reflow md --check`、
  `pnpm --dir plugins/dsh-acp-agents run test:unit`（269/269）与 `node --test tools/dsh-release/cli.test.mts` 全部通过。
- 尚未在真实 DSH Desktop 窗口中人工点击冒烟（已通过 React 19 渲染与跨包 Host 联调覆盖核心行为）。
