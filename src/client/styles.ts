/**
 * Stylesheet for `@miorin/dsh-the-harness` inspector, ACP companion drawer,
 * and detail-page settings panel.
 *
 * Uses host `--dsw-alias-*` tokens exclusively, wraps `:hover` inside
 * `@media (hover: hover)`, and hides the section heading when hosted inside an
 * aggregate member container (`[data-dsh-aggregate-member]`).
 *
 * @module @miorin/dsh-the-harness/client/styles
 */

export const HARNESS_STYLES = `
.th-root {
  container-type: inline-size;
  min-width: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  color: var(--dsw-alias-label-primary, #1f2328);
  background: var(--dsw-alias-bg-base, transparent);
  font-size: 13px;
  line-height: 1.45;
}

.th-header {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px 10px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.2));
}

.th-header-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.th-status-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-weight: 500;
  font-size: 13px;
}

.th-header-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.th-meta-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
  font-variant-numeric: tabular-nums;
}

.th-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  font-weight: 500;
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.1));
  color: var(--dsw-alias-label-secondary, #4b5563);
}

.th-badge[data-tone="validated"],
.th-badge[data-tone="local"] {
  color: var(--dsw-alias-state-success-primary, #0f766e);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #0f766e) 12%, transparent);
}

.th-badge[data-tone="wake"],
.th-badge[data-tone="warning"] {
  color: var(--dsw-alias-state-warning-primary, #b45309);
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #b45309) 14%, transparent);
}

.th-badge[data-tone="candidate"] {
  color: var(--dsw-alias-state-business-primary, #2563eb);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #2563eb) 12%, transparent);
}

.th-notice {
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--dsw-alias-label-tertiary, #6b7280);
  padding: 6px 8px;
  border-radius: 6px;
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.2));
}

.th-tabs {
  padding: 8px 14px 4px;
}

.th-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.th-stats-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.th-stat-box {
  padding: 8px 10px;
  border-radius: 8px;
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.2));
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.th-stat-val {
  font-size: 16px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.th-stat-lbl {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
}

.th-node {
  border-left: 1.5px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28));
  padding: 6px 0 6px 10px;
  margin-left: 4px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.th-node[data-matched="true"] {
  border-left-color: var(--dsw-alias-state-business-primary, #2563eb);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #2563eb) 7%, transparent);
  border-radius: 0 6px 6px 0;
  padding-right: 8px;
}

.th-node-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.th-node-name {
  font-weight: 600;
  font-size: 12.5px;
}

.th-node-meta {
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
  overflow-wrap: anywhere;
}

.th-pre {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.2));
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.th-kv-row {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.16));
  font-size: 12px;
}

.th-kv-key {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--dsw-alias-label-secondary, #4b5563);
}

.th-kv-val {
  color: var(--dsw-alias-label-primary, #1f2328);
  text-align: right;
  overflow-wrap: anywhere;
}

.th-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.th-field-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #4b5563);
}

.th-textarea {
  width: 100%;
  box-sizing: border-box;
  min-height: 76px;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28));
  background: transparent;
  color: inherit;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  resize: vertical;
}

.th-textarea:focus-visible,
.th-pill-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #2563eb));
  outline-offset: 2px;
}

.th-error {
  font-size: 12px;
  color: var(--dsw-alias-state-error-primary, #dc2626);
}

.th-empty {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
  padding: 8px 0;
}

.th-card-item {
  padding: 8px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.18));
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.th-card-actions {
  display: flex;
  gap: 8px;
}

/* ACP-Sessions companion overlay pill & right-edge drawer */
.th-overlay-anchor {
  position: fixed;
  top: 10px;
  right: 14px;
  z-index: 30;
  pointer-events: auto;
}

.th-pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border-radius: 999px;
  corner-shape: round;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3));
  background: var(--dsw-alias-bg-layer-1, rgba(255, 255, 255, 0.92));
  color: var(--dsw-alias-label-primary, #1f2328);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

@media (hover: hover) {
  .th-pill-btn:hover {
    background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.1));
  }
}

.th-drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(420px, 92vw);
  z-index: 35;
  pointer-events: auto;
  background: var(--dsw-alias-bg-base, #ffffff);
  border-left: 0.5px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28));
  box-shadow: -8px 0 24px rgba(0, 0, 0, 0.08);
  display: flex;
  flex-direction: column;
}

/* Detail-page settings panel */
.th-settings-root {
  container-type: inline-size;
  min-width: 0;
}

.th-settings-head {
  font-size: 14px;
  line-height: 20px;
  font-weight: 500;
  margin: 0 0 6px;
}

[data-dsh-aggregate-member] .th-settings-head {
  display: none;
}

@media (pointer: coarse) {
  .th-root input,
  .th-root textarea,
  .th-settings-root input {
    font-size: 16px;
  }
}
`
