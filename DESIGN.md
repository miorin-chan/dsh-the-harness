# The Harness 行为树伴侣产品设计

## 要解决的问题

`EvolvingLMMs-Lab/the-harness`（`@lmmslab/harness` 0.87+）通过本机 Python `Session Host` 驱动可中断执行程序、
响应式行为树（`runtime/reactive/tree.py`）、共享黑板与按证据等级演进的学习库。
在 DeepSeek Harness（DSH）中，通用的多轮外部对话与单次委派已经由厂商中立的 `@miorin/dsh-acp-agents` 承担；
但仅有通用对话界面仍缺少三类面向 `the-harness` 的关键能力：

1. **协议桥接**：`harness 0.87.0` 原生暴露 `Session Host` HTTP/SSE 与 `harness run rpc` JSONL 协议，
   并未自带 ACP v1 stdio 服务端命令，无法直接作为一条标准 ACP profile 接入 `dsh-acp-agents`。
2. **行为树与黑板可观测性**：用户在 DSH 内无法查看当前生效的反射树节点、0-Token 吸收计数 vs 模型唤醒计数、
   实时黑板状态、学习库证据等级，也无法在零副作用的前提下执行 0-Token 干跑（Dry-Run）验证。
3. **后台自主唤醒入账与安全治理**：当常驻 `Session Host` 在空闲期因行为树升级触发后台自主唤醒时，
   需要把唤醒过程桥接回对应 ACP 对话流，同时把策略晋升与唤醒总停开关严格保留给人类 UI 确认。

## 目标体验与边界

- **独立单包，不纳入模块化改良计划（Atlas）**：
  `dsh-atlas-runtime` 仅收敛厂商中立的多后端运行时桥接（`dsh-byo-service-hosts` 与 `dsh-acp-agents`）。
  本插件强绑定单一上游运行时（`the-harness` / Python 3.11+）且随上游协议演进迭代，
  因此保持独立发布包 `@miorin/dsh-the-harness`，不加入任何 Atlas 聚合卡；
  无论用户是独立安装 `dsh-acp-agents` 还是在 `dsh-atlas-runtime` 中启用它，
  本插件均通过 Cordis 根服务（Host `acpSessions` 与 Client `acpActiveSession`）动态协同。
- **绝不重造聊天框**：不新增第二套聊天主舞台、消息渲染器或权限弹窗；多轮对话与审批全部复用 `@miorin/dsh-acp-agents`，
  本插件随包提供零外部依赖的 ACP v1 stdio 桥接脚本 `lib/acp-bridge.js`。
- **双挂载位共享同一检查台**：
  - 在原生 DSH 对话中（`activePanelId === null`），注册原生右侧栏标签页（`sidebar.right.pane.tab`）。
  - 在 `acp-sessions` 主面板中（因 DSH 原生 `RightbarRoot` 在非原生会话视图下隐藏右侧栏），订阅 `acpActiveSession`
    并在聚焦到已配置的 The Harness profile 时通过 `shell.overlay` 显示紧凑右上角胶囊与可收起右侧检查抽屉；
    在其他主面板或无关 profile 下返回 `null`、零 DOM 占位。
- **单点隔离上游漂移**：所有上游路径、CLI 调用、
  Session Host HTTP/SSE 路由与字段解析集中于 `src/lib/harness-adapter.ts`。
  仅允许连接本机回环地址（`127.0.0.1` / `localhost`），拒绝非回环 `host.json` URL；
  上游接口 404 或版本变化时仅降级只读视图并提示原因，不影响 `dsh-acp-agents` 对话。
- **严格守护进程所有权与权限边界**：本插件永不静默拉起孤儿守护进程，
  停用或卸载时也绝不终止用户已运行的 `harness` Session Host；检查台显式提示上游运行在 DSH 操作系统沙箱之外；
  策略晋升、驳回与唤醒总停开关仅通过鉴权 UI 路由提供，不向模型暴露任何自批工具。

## 成功标准

| 场景 | 可观察结果 |
| --- | --- |
| 独立运行与动态协同 | 单独启用本插件时，详情页设置、原生右侧栏标签页与离线只读视图正常工作；随后启用独立版或聚合版 `dsh-acp-agents` 时自动建立 `acpSessions` / `acpActiveSession` 联动，停用任一方均干净释放资源且不报错。 |
| 内置 ACP v1 桥接与解绑收尾 | 将 `dsh-acp-agents` profile 指向 `lib/acp-bridge.js`（`idleTimeoutMs: 0`、`teardownMode: 'detach'`）时，可完成 `initialize`、`session/new`、`session/load`、`session/prompt`、权限审批与 `x-harness/*` 扩展帧透传；`stdin` EOF 断开桥接时不关闭外部 Session Host 会话。 |
| 后台自主 `wake` 入账与总停开关 | 当 Session Host 对已分离的 Harness 会话触发自主唤醒时，伴侣桥接通过 `beginAutonomousTurn` 写入 `kind: 'wake'` 轮次与流式回复；在检查台或设置页关闭唤醒桥接开关后，后台流立即停止不再触发新唤醒轮次。 |
| 0-Token 干跑与上游降级 | 输入模拟 `{ event, facts }` 执行 Dry-Run，返回精确命中路径、预测原语与是否唤醒模型，不产生真实副作用与模型调用；当 Session Host 离线或返回 404 时降级为离线文件视图并展示启动指引，拒绝非回环 `host.json` 地址。 |
| 人工独占治理与 `acp-sessions` 隔离 | 仅经鉴权 `/api/the-harness/governance` 路由可执行候选分支晋升/归档（限制在工作区 `tree/candidates/` 内），无模型自批工具；`acp-sessions` 伴侣抽屉仅在聚焦已配置的 Harness profile 时显示，切回 Codex/Claude 或原生对话立即隐藏。 |

兼容条件、构建校验与维护说明见[项目文档索引](docs/README.md)。
