# @miorin/dsh-the-harness

Standalone companion plugin for `EvolvingLMMs-Lab/the-harness` (`@lmmslab/harness` 0.87+)
in DeepSeek Harness (`>=0.2.3-alpha.4 <0.2.4-0`).

## Purpose

- **Built-in ACP v1 stdio bridge (`lib/acp-bridge.js`)**: connects `@miorin/dsh-acp-agents`
  to a local `harness` Session Host (HTTP/SSE) or `harness run rpc` with `session/load` resume,
  permission approval mapping, `x-harness/*` extension notifications, unsolicited autonomous wake turns,
  and `teardownMode: 'detach'` stdin-EOF detachment.
- **Behavior-tree inspector**: renders live `harness` reflex trees (`spans.note("reflexes")`),
  workspace Git-backed `tree/*.json` + `SKILL.md` CDL (`achieves`/`check`), blackboard state, active workers,
  recent wakes, a zero-side-effect 0-Token Dry-Run sandbox, and human-only candidate promotion/archive controls.
- **Dual native surfaces**: registers a native right-sidebar tab (`sidebar.right.pane.tab`)
  in regular DSH conversations and an opt-in companion drawer (`shell.overlay`) driven by `acpActiveSession`
  when viewing a Harness profile in `acp-sessions`.
- **Standalone by design**: intentionally kept outside all Atlas (`dsh-atlas-*`) aggregate bundles
  because it targets a single upstream Python runtime while interoperating cleanly
  with either standalone `@miorin/dsh-acp-agents` or `dsh-atlas-runtime`.

## Getting Started

1. Ensure `@lmmslab/harness` (`harness >= 0.87.0`) and Python 3.11+ are installed locally.
2. Build and install this plugin bundle alongside `@miorin/dsh-acp-agents`:

   ```sh
   pnpm install
   npm test
   ```

3. Open **Plugins → The Harness Companion** to copy the ready-to-paste `dsh-acp-agents` profile snippet pointing
   at `lib/acp-bridge.js` (`idleTimeoutMs: 0`, `teardownMode: detach`).
4. Optionally run a resident Session Host (`python3 -m harness.host.server`, or manage it
   via `@miorin/dsh-byo-service-hosts`) for `session/load` continuity and background autonomous wakes.

## Boundaries

- Disabling or removing this plugin never stops or terminates your local `harness` Session Host.
- `host.json` discovery strictly enforces loopback-only (`127.0.0.1` / `localhost`) HTTP endpoints.
- Upstream `the-harness` executes outside DSH's OS sandbox; review upstream permissions
  before enabling desktop automation.

See [DESIGN.md](DESIGN.md) for product goals and [docs/README.md](docs/README.md)
for verification and maintenance notes.
Chinese documentation: [README.zh.md](README.zh.md).
