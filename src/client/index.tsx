/**
 * Client half of `@miorin/dsh-the-harness`.
 *
 * Contributes:
 * 1. Native right-sidebar tab (`sidebar.right.pane.tab` + `sidebar.right.pane.tab.title`)
 *    for inspecting behavior trees, blackboard state, 0-Token dry-runs, and learned
 *    libraries inside native DSH conversations (`activePanelId === null`).
 * 2. Companion right-edge drawer (`shell.overlay`, `id: 'dsh-the-harness-acp-inspector'`)
 *    driven by `@miorin/dsh-acp-agents`'s optional `acpActiveSession` service,
 *    rendering ONLY when `acp-sessions` is active and focused on a configured
 *    The Harness profile (zero DOM elsewhere).
 * 3. Plugin detail-page settings (`plugins.bundle.config`) built with
 *    `@miorin/dsh-plugin-knobs-ui`.
 *
 * @module @miorin/dsh-the-harness/client
 */

import { useEffect, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SidebarRightTabDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SlotComponent } from '@deepseek-ai/dsh-client-ui-slots'
import type { AcpActiveSessionService, AcpActiveSessionSnapshot } from '@miorin/dsh-acp-agents/companion'
import { requestJsonResult } from '@miorin/dsh-http-bridge/client'

declare module '@deepseek-ai/cordis' {
  interface Context {
    acpActiveSession: AcpActiveSessionService
  }
}
import {
  DEFAULT_PROFILE_IDS,
  HARNESS_SETTINGS_PATH,
  type HarnessCompanionSettings,
} from '../lib/protocol.js'
import { HarnessInspectorView, type InspectorT } from './inspector.js'
import { INSPECTOR_NS, SETTINGS_NS, inspectorLabels, settingsLabels, type InspectorKey } from './locales.js'
import { HarnessSettingsPanel } from './settings.js'
import { HARNESS_STYLES } from './styles.js'

const PACKAGE_NAME = '@miorin/dsh-the-harness'
const TAB_ID = 'dsh-the-harness'
const TAB_KIND = 'the-harness'
const GUIDE_ID = 'the-harness'
const GUIDE_ORDER = 25
const OVERLAY_ID = 'dsh-the-harness-acp-inspector'

export const inject = ['slots', 'locale'] as const

interface SlotRegistryFace {
  inject(name: string, register: () => () => void): () => void
  register(options: Record<string, unknown>, component: SlotComponent<never>): () => void
}

function TreeGlyph({ size = 16 }: { readonly size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 4.2V8.2M8 8.2L4.2 11.4M8 8.2L11.8 11.4M8 8.2V12.2"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="3" r="1.5" fill="currentColor" />
      <circle cx="4.2" cy="12.2" r="1.3" fill="currentColor" />
      <circle cx="8" cy="13" r="1.15" fill="currentColor" />
      <circle cx="11.8" cy="12.2" r="1.3" fill="currentColor" />
    </svg>
  )
}

export interface AcpOverlayProps {
  readonly activeSession: AcpActiveSessionService
  readonly t: InspectorT
  readonly initialProfileIds?: readonly string[]
}

/**
 * Companion right-edge drawer overlay mounted ONLY when `acp-sessions` is active
 * and focused on a profile configured as The Harness.
 */
export function AcpCompanionOverlay({ activeSession, t, initialProfileIds }: AcpOverlayProps) {
  const snapshot: AcpActiveSessionSnapshot = useSyncExternalStore(
    activeSession.subscribe,
    activeSession.getSnapshot,
    activeSession.getSnapshot,
  )
  const [profileIds, setProfileIds] = useState<readonly string[]>(initialProfileIds ?? DEFAULT_PROFILE_IDS)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (initialProfileIds !== undefined) return
    const controller = new AbortController()
    void (async () => {
      try {
        const res = await requestJsonResult(HARNESS_SETTINGS_PATH, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        })
        if (!res.ok) return
        const body = res.data as { ok?: boolean; settings?: HarnessCompanionSettings } | undefined
        if (body?.ok && body.settings?.profileIds) setProfileIds(body.settings.profileIds)
      } catch {
        // Keep defaults if offline.
      }
    })()
    return () => { controller.abort() }
  }, [initialProfileIds])

  const matchesProfile = snapshot.profileId !== undefined && profileIds.includes(snapshot.profileId)
  if (!snapshot.panelActive || !matchesProfile) {
    return null
  }

  const dotState = snapshot.status === 'running' || snapshot.status === 'starting'
    ? 'ongoing'
    : snapshot.status === 'error'
      ? 'error'
      : snapshot.live
        ? 'done'
        : 'idle'

  return (
    <>
      {!open && (
        <div className="th-overlay-anchor" data-the-harness-overlay-pill="true">
          <button
            type="button"
            className="th-pill-btn"
            onClick={() => setOpen(true)}
            aria-label={t('drawerToggle')}
          >
            <TreeGlyph size={14} />
            <span>{t('drawerToggle')}</span>
            <StateDot state={dotState} />
          </button>
        </div>
      )}
      {open && (
        <aside className="th-drawer" data-the-harness-drawer="true" aria-label={t('tabTitle')}>
          <HarnessInspectorView
            t={t}
            {...snapshot.cwd === undefined ? {} : { cwd: snapshot.cwd }}
            {...snapshot.conversationId === undefined ? {} : { conversationId: snapshot.conversationId }}
            {...snapshot.acpSessionId === undefined ? {} : { runId: snapshot.acpSessionId }}
            onClose={() => setOpen(false)}
          />
        </aside>
      )}
    </>
  )
}

export function apply(ctx: Context): void {
  const slots = (ctx as unknown as { readonly slots: SlotRegistryFace }).slots

  ctx.effect(() => ctx.locale.register(INSPECTOR_NS, inspectorLabels), 'dsh-the-harness: inspector locale')
  ctx.effect(() => ctx.locale.register(SETTINGS_NS, settingsLabels), 'dsh-the-harness: settings locale')

  ctx.effect(() => {
    if (typeof document === 'undefined') return () => {}
    const style = document.createElement('style')
    style.dataset.plugin = 'dsh-the-harness'
    style.textContent = HARNESS_STYLES
    document.head.appendChild(style)
    return () => { style.remove() }
  }, 'dsh-the-harness: styles')

  const bound = ctx.locale.bind(INSPECTOR_NS) as unknown as (key: string) => string
  const t: InspectorT = (key: InspectorKey) => bound(key)

  // 1. Plugin detail-page runtime settings (`plugins.bundle.config`).
  ctx.effect(() => slots.inject('plugins.bundle.config', () => slots.register({
    name: 'plugins.bundle.config',
    key: PACKAGE_NAME,
    locale: SETTINGS_NS,
  }, HarnessSettingsPanel as unknown as SlotComponent<never>)), 'dsh-the-harness: bundle config')

  // 2. Native right-sidebar tab (`sidebar.right.pane.tab`) for native DSH conversations.
  ctx.inject(['sidebarRight', 'sidebarRightTabs'], scope => {
    const definition: SidebarRightTabDefinition = {
      id: TAB_ID,
      kind: TAB_KIND,
      title: () => t('tabTitle'),
      guide: [{
        id: GUIDE_ID,
        order: GUIDE_ORDER,
        title: () => t('tabTitle'),
        description: () => t('guideDescription'),
        icon: TreeGlyph,
      }],
    }

    function SidebarTabBody() {
      return <HarnessInspectorView t={t} />
    }

    function SidebarTabTitle() {
      return (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <TreeGlyph size={14} />
          <span>{t('tabTitle')}</span>
        </span>
      )
    }

    scope.effect(() => scope.sidebarRightTabs.register(definition), 'dsh-the-harness: sidebar tab type')
    scope.effect(() => slots.inject('sidebar.right.pane.tab', () => slots.register({
      name: 'sidebar.right.pane.tab',
      key: TAB_ID,
      locale: INSPECTOR_NS,
    }, SidebarTabBody as unknown as SlotComponent<never>)), 'dsh-the-harness: sidebar tab body')
    scope.effect(() => slots.inject('sidebar.right.pane.tab.title', () => slots.register({
      name: 'sidebar.right.pane.tab.title',
      key: TAB_ID,
      locale: INSPECTOR_NS,
    }, SidebarTabTitle as unknown as SlotComponent<never>)), 'dsh-the-harness: sidebar tab title')
  })

  // 3. Companion drawer inside `acp-sessions` when `@miorin/dsh-acp-agents` exposes `acpActiveSession`.
  ctx.inject(['acpActiveSession'], scope => {
    function OverlayWrapper() {
      return <AcpCompanionOverlay activeSession={scope.acpActiveSession} t={t} />
    }
    scope.effect(() => slots.inject('shell.overlay', () => slots.register({
      name: 'shell.overlay',
      id: OVERLAY_ID,
      order: 40,
      locale: INSPECTOR_NS,
    }, OverlayWrapper as unknown as SlotComponent<never>)), 'dsh-the-harness: acp overlay drawer')
  })
}
