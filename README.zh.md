# @miorin/dsh-the-harness（The Harness 行为树伴侣）

面向 `EvolvingLMMs-Lab/the-harness`（`@lmmslab/harness` 0.87+）的 DeepSeek Harness（`>=0.2.3-alpha.4 <0.2.4-0`）
独立伴侣插件。

## 用途与边界

- **内置 ACP v1 stdio 桥接（`lib/acp-bridge.js`）**：
  将本机 `harness` Session Host（HTTP/SSE）或 `harness run rpc` 桥接为标准 ACP v1 接口，
  配合 `@miorin/dsh-acp-agents` 实现多轮对话、`session/load` 恢复、权限审批、`x-harness/*` 扩展帧透传、
  `teardownMode: 'detach'` 安全解绑与后台自主唤醒。
- **行为树检查台与 0-Token 干跑沙盘**：汇总实时 `harness` 反射树（`spans.note("reflexes")`）、
  工作区 `tree/*.json` 与 `SKILL.md` CDL（`achieves`/`check`）、黑板键值、活跃 Worker、学习库证据等级，
  并提供零副作用 0-Token 干跑与仅限人工确认的策略候选晋升/归档。
- **原生与 ACP 双视图挂载**：在原生会话挂载右侧栏标签页（`sidebar.right.pane.tab`）；
  在 `acp-sessions` 主舞台聚焦至已配置的 Harness profile 时自动显示紧凑右上角胶囊与右侧检查抽屉，在其他会话零占位。
- **独立发布，不纳入模块化改良计划（Atlas）**：本插件面向单一上游 Python 运行时，
  保持独立安装；无论 `@miorin/dsh-acp-agents` 是单独安装还是在「运行时模块化改良计划」中启用，
  均可经 Cordis `acpSessions` / `acpActiveSession` 自动联动。

## 快速开始

1. 在本机安装 `@lmmslab/harness`（`harness >= 0.87.0`）与 Python 3.11+。
2. 安装依赖并构建测试：

   ```sh
   pnpm install
   npm test
   ```

3. 在 DSH **插件 → The Harness 行为树伴侣** 详情页复制生成的 ACP profile 片段（指向 `lib/acp-bridge.js`，
   配 `idleTimeoutMs: 0` 与 `teardownMode: detach`），写入「外部 ACP 智能体」的 `cordis.patch.yml`。
4. 需要常驻恢复与后台自主唤醒时，
   手动运行 `python3 -m harness.host.server`（或交由 `@miorin/dsh-byo-service-hosts` 托管）。

## 安全与所有权说明

- 停用或卸载本插件仅关闭本插件自身的 SSE 监听与定时器，绝不终止本机已运行的 `harness` Session Host。
- `host.json` 仅允许本机回环 HTTP 地址（`127.0.0.1` / `localhost`），拒绝外部主机 URL。
- `the-harness` 运行在 DSH 操作系统沙箱之外，开启桌面操作前请核对上游权限策略。

产品设计与验收标准见 [DESIGN.md](DESIGN.md)，验证与维护记录见 [docs/README.md](docs/README.md)。
英文文档见 [README.md](README.md)。
