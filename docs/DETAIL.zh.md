面向 `EvolvingLMMs-Lab/the-harness`（`@lmmslab/harness` 0.87+）的独立伴侣插件（不纳入模块化改良计划聚合包）。
自动探测并只读附着本机 `harness` Session Host，提供行为树/反射节点拓扑、黑板与学习库观测、0-Token 干跑沙盘，
内置面向 `@miorin/dsh-acp-agents` 的 ACP v1 stdio 桥接脚本（`lib/acp-bridge.js`），并将后台自主唤醒桥接入对应 ACP 会话。

- 绝不重造聊天框；与独立安装或运行时 Atlas 内的 `@miorin/dsh-acp-agents` 协同工作。
- 停用或卸载本插件不会终止本机常驻 `harness` Session Host。
- 上游运行时不受 DSH 操作系统沙箱约束，开启桌面控制前请核对上游权限策略。

[查看完整使用指南](https://github.com/miorin-chan/dsh-the-harness/blob/main/README.zh.md)
