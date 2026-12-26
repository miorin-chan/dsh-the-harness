# Changelog

## 0.1.1 — 2026-12-26

- Support the DSH 0.4.0 release line.
- Keep badges and the status pill round.

## 0.1.0 — 2026-12-11

- Initial standalone release of `@miorin/dsh-the-harness` (intentionally kept outside Atlas aggregate bundles).
- Add single-boundary upstream adapter (`src/lib/harness-adapter.ts`) for `@lmmslab/harness` 0.87+ CLI,
  loopback-guarded Session Host HTTP/SSE (`DATA/host/host.json`), and offline `$HARNESS_HOME/libraries` inspection
  with progressive version-drift degradation.
- Add built-in zero-dependency ACP v1 stdio bridge (`lib/acp-bridge.js`) translating ACP v1 (`initialize`,
  `session/new`, `session/load`, `session/prompt`, `session/cancel`, `session/set_config_option`,
  `session/request_permission`) onto `harness` Session Host HTTP/SSE or `harness run rpc`,
  forwarding `x-harness/*` extension frames and unsolicited autonomous wake turns, and detaching cleanly on stdin EOF.
- Add unified behavior-tree inspector and zero-side-effect 0-Token Dry-Run evaluator (`src/lib/tree-inspector.ts`),
  Host companion wake bridge (`src/lib/companion-bridge.ts`),
  authenticated `/api/the-harness/*` HTTP/SSE routes (`src/lib/routes.ts`),
  and `the_harness_settings` storage domain (`src/lib/settings-store.ts`).
- Add shared 4-section inspector UI mounted in both DSH's native right sidebar (`sidebar.right.pane.tab`)
  and the `acp-sessions` companion drawer (`shell.overlay` gated by `acpActiveSession`),
  plus `@miorin/dsh-plugin-knobs-ui` detail-page settings across all 8 locales.
