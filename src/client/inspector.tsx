/**
 * Shared 4-section behavior-tree inspector component (`<HarnessInspectorView />`).
 *
 * Rendered both inside DSH's native right-sidebar tab (`sidebar.right.pane.tab`
 * for native conversations) and inside the `acp-sessions` companion drawer
 * (`shell.overlay` when `acpActiveSession.panelActive === true`).
 *
 * @module @miorin/dsh-the-harness/client/inspector
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Button,
  IconCloseOutlineRegular,
  IconRefreshOutlineRegular,
  Input,
  SegmentedControl,
  StateDot,
  Switch,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  HARNESS_DRY_RUN_PATH,
  HARNESS_EVENTS_PATH,
  HARNESS_GOVERNANCE_PATH,
  HARNESS_INSPECTOR_PATH,
  type HarnessDryRunResult,
  type HarnessInspectorSnapshot,
  type HarnessTreeNodeView,
} from '../lib/protocol.js'
import type { InspectorKey } from './locales.js'

export type InspectorT = (key: InspectorKey) => string

export interface HarnessInspectorProps {
  readonly t: InspectorT
  readonly cwd?: string
  readonly conversationId?: string
  readonly runId?: string
  readonly onClose?: () => void
  readonly initialSnapshot?: HarnessInspectorSnapshot
}

type InspectorTab = 'tree' | 'blackboard' | 'dryrun' | 'policies'

function daemonDotState(
  compatibility: HarnessInspectorSnapshot['status']['daemon']['compatibility'],
): 'done' | 'warning' | 'idle' | 'error' {
  if (compatibility === 'compatible') return 'done'
  if (compatibility === 'degraded') return 'warning'
  if (compatibility === 'incompatible') return 'error'
  return 'idle'
}

function daemonStatusKey(
  compatibility: HarnessInspectorSnapshot['status']['daemon']['compatibility'],
): InspectorKey {
  if (compatibility === 'compatible') return 'statusOnline'
  if (compatibility === 'degraded') return 'statusDegraded'
  if (compatibility === 'incompatible') return 'statusIncompatible'
  return 'statusOffline'
}

function TreeNodeBranch({
  node,
  matchedSet,
  t,
}: {
  readonly node: HarnessTreeNodeView
  readonly matchedSet: ReadonlySet<string>
  readonly t: InspectorT
}) {
  const matched = matchedSet.has(node.path) || matchedSet.has(node.id)
  return (
    <div className="th-node" data-matched={matched ? 'true' : undefined}>
      <div className="th-node-head">
        <span className="th-node-name">{node.name}</span>
        <span className="th-badge">{node.kind}</span>
        <span className="th-badge" data-tone={node.evidence === 'validated' ? 'validated' : undefined}>
          {node.evidence}
        </span>
        {!node.started && <span className="th-badge" data-tone="warning">{t('nodeInactive')}</span>}
        {node.running && <span className="th-badge" data-tone="candidate">{t('nodeRunning')}</span>}
      </div>
      <div className="th-node-meta">
        <span>when: {node.when}</span>
        {' · '}
        <span>do: {node.action}</span>
        {(node.absorbedCount > 0 || node.wakeCount > 0 || node.triggeredCount > 0) && (
          <span>
            {' · '}
            {`${String(node.absorbedCount)} local / ${String(node.wakeCount)} wake`}
          </span>
        )}
      </div>
      {node.cdl && (
        <div className="th-node-meta">
          {node.cdl.achieves && <span>{`${t('cdlAchieves')}: ${node.cdl.achieves}`}</span>}
          {node.cdl.achieves && node.cdl.check && ' · '}
          {node.cdl.check && <span>{`${t('cdlCheck')}: ${node.cdl.check}`}</span>}
        </div>
      )}
      {node.children.map(child => (
        <TreeNodeBranch key={child.id} node={child} matchedSet={matchedSet} t={t} />
      ))}
    </div>
  )
}

export function HarnessInspectorView({
  t,
  cwd,
  conversationId,
  runId,
  onClose,
  initialSnapshot,
}: HarnessInspectorProps) {
  const [tab, setTab] = useState<InspectorTab>('tree')
  const [snapshot, setSnapshot] = useState<HarnessInspectorSnapshot | undefined>(initialSnapshot)
  const [loading, setLoading] = useState<boolean>(initialSnapshot === undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [copied, setCopied] = useState(false)

  // Dry-run sandbox state
  const [dryEvent, setDryEvent] = useState('tick')
  const [dryFacts, setDryFacts] = useState('{}')
  const [dryRunning, setDryRunning] = useState(false)
  const [dryError, setDryError] = useState<string | undefined>(undefined)
  const [dryResult, setDryResult] = useState<HarnessDryRunResult | undefined>(undefined)

  const [govMessage, setGovMessage] = useState<string | undefined>(undefined)

  const fetchSnapshot = useCallback(async (signal?: AbortSignal) => {
    const params = new URLSearchParams()
    if (cwd) params.set('cwd', cwd)
    if (conversationId) params.set('conversationId', conversationId)
    if (runId) params.set('runId', runId)
    const qs = params.toString()
    try {
      const res = await fetch(`${HARNESS_INSPECTOR_PATH}${qs ? `?${qs}` : ''}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal,
      })
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`)
      const body = (await res.json()) as { ok?: boolean; snapshot?: HarnessInspectorSnapshot }
      if (body.ok !== true || body.snapshot === undefined) throw new Error('Invalid snapshot payload')
      setSnapshot(body.snapshot)
      setError(undefined)
    } catch (err) {
      if (signal?.aborted) return
      setError(err instanceof Error ? err.message : t('loadError'))
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [cwd, conversationId, runId, t])

  useEffect(() => {
    if (initialSnapshot !== undefined) return
    const controller = new AbortController()
    void fetchSnapshot(controller.signal)

    let es: EventSource | undefined
    if (typeof EventSource !== 'undefined') {
      try {
        es = new EventSource(HARNESS_EVENTS_PATH)
        es.addEventListener('change', () => {
          void fetchSnapshot(controller.signal)
        })
      } catch {
        es = undefined
      }
    }
    return () => {
      controller.abort()
      es?.close()
    }
  }, [fetchSnapshot, initialSnapshot])

  const matchedSet = useMemo(() => {
    const set = new Set<string>()
    if (dryResult !== undefined) {
      for (const path of dryResult.matchedPath) set.add(path)
    }
    return set
  }, [dryResult])

  const handleToggleWakeBridge = useCallback(async (next: boolean) => {
    try {
      const res = await fetch(HARNESS_GOVERNANCE_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ action: 'setWakeBridge', enabled: next }),
      })
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`)
      await fetchSnapshot()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [fetchSnapshot])

  const handleRunDryRun = useCallback(async () => {
    setDryError(undefined)
    let factsObj: Record<string, unknown>
    try {
      const parsed = JSON.parse(dryFacts.trim() || '{}') as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        setDryError(t('dryRunInvalidJson'))
        return
      }
      factsObj = parsed as Record<string, unknown>
    } catch {
      setDryError(t('dryRunInvalidJson'))
      return
    }
    setDryRunning(true)
    try {
      const res = await fetch(HARNESS_DRY_RUN_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          event: dryEvent.trim() || 'tick',
          facts: factsObj,
          ...cwd ? { cwd } : {},
          ...conversationId ? { conversationId } : {},
          ...runId ? { runId } : {},
        }),
      })
      const data = (await res.json()) as HarnessDryRunResult & { ok?: boolean; error?: { message?: string } }
      if (!res.ok || data.ok !== true) {
        setDryError(data.error?.message ?? `HTTP ${String(res.status)}`)
        return
      }
      setDryResult(data)
    } catch (err) {
      setDryError(err instanceof Error ? err.message : String(err))
    } finally {
      setDryRunning(false)
    }
  }, [cwd, conversationId, runId, dryEvent, dryFacts, t])

  const handleCandidateDecision = useCallback(async (candidateId: string, action: 'promoteCandidate' | 'rejectCandidate') => {
    const targetCwd = snapshot?.cwd ?? cwd
    if (!targetCwd) return
    setGovMessage(undefined)
    try {
      const res = await fetch(HARNESS_GOVERNANCE_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ action, cwd: targetCwd, candidateId }),
      })
      const body = (await res.json()) as { ok?: boolean; message?: string; error?: { message?: string } }
      if (!res.ok || body.ok !== true) {
        setGovMessage(body.error?.message ?? `HTTP ${String(res.status)}`)
        return
      }
      setGovMessage(body.message)
      await fetchSnapshot()
    } catch (err) {
      setGovMessage(err instanceof Error ? err.message : String(err))
    }
  }, [snapshot?.cwd, cwd, fetchSnapshot])

  const handleCopySnippet = useCallback(() => {
    const yaml = snapshot?.status.bridge.profileSnippetYaml
    if (!yaml) return
    void navigator.clipboard?.writeText(yaml).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    }).catch(() => {})
  }, [snapshot?.status.bridge.profileSnippetYaml])

  const segmentOptions = useMemo(() => [
    { value: 'tree', label: t('sectionTree') },
    { value: 'blackboard', label: t('sectionBlackboard') },
    { value: 'dryrun', label: t('sectionDryRun') },
    { value: 'policies', label: t('sectionPolicies') },
  ], [t])

  if (loading && snapshot === undefined) {
    return (
      <div className="th-root">
        <div className="th-body">
          <div className="th-empty">{t('loading')}</div>
        </div>
      </div>
    )
  }

  const daemon = snapshot?.status.daemon
  const bridge = snapshot?.status.bridge

  return (
    <div className="th-root">
      <div className="th-header">
        <div className="th-header-top">
          <div className="th-status-row">
            <StateDot state={daemon ? daemonDotState(daemon.compatibility) : 'idle'} />
            <span>{daemon ? t(daemonStatusKey(daemon.compatibility)) : t('statusOffline')}</span>
            {daemon?.version && <span className="th-badge">v{daemon.version}</span>}
          </div>
          <div className="th-header-actions">
            <Button
              variant="outline"
              size="sm"
              aria-label={t('refresh')}
              onClick={() => { void fetchSnapshot() }}
            >
              <IconRefreshOutlineRegular size={14} />
            </Button>
            {onClose && (
              <Button
                variant="outline"
                size="sm"
                aria-label={t('closeDrawer')}
                onClick={onClose}
              >
                <IconCloseOutlineRegular size={14} />
              </Button>
            )}
          </div>
        </div>

        <div className="th-meta-strip">
          <span className="th-badge" data-tone={bridge?.acpCompanionConnected ? 'local' : undefined}>
            {bridge?.acpCompanionConnected ? t('acpLinked') : t('acpUnlinked')}
          </span>
          {snapshot?.status.cli.version && (
            <span className="th-badge">CLI {snapshot.status.cli.version}</span>
          )}
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 'auto' }}>
            <span>{t('wakeBridgeLabel')}</span>
            <Switch
              label={t('wakeBridgeLabel')}
              checked={bridge?.wakeBridgeEnabled ?? true}
              onChange={(checked: boolean) => { void handleToggleWakeBridge(checked) }}
            />
          </label>
        </div>

        {daemon?.error && <div className="th-error">{daemon.error}</div>}
        {error && <div className="th-error">{error}</div>}
        <div className="th-notice">{t('securityNotice')}</div>
      </div>

      <div className="th-tabs">
        <SegmentedControl
          id="th-inspector-tabs"
          label={t('tabTitle')}
          value={tab}
          options={segmentOptions}
          onChange={(next: string) => setTab(next as InspectorTab)}
        />
      </div>

      <div className="th-body">
        {tab === 'tree' && (
          <>
            <div className="th-stats-grid">
              <div className="th-stat-box">
                <span className="th-stat-val">{snapshot?.stats.totalNodes ?? 0}</span>
                <span className="th-stat-lbl">{t('statNodes')}</span>
              </div>
              <div className="th-stat-box">
                <span className="th-stat-val">{snapshot?.stats.absorbedZeroToken ?? 0}</span>
                <span className="th-stat-lbl">{t('statAbsorbed')}</span>
              </div>
              <div className="th-stat-box">
                <span className="th-stat-val">{snapshot?.stats.modelWakes ?? 0}</span>
                <span className="th-stat-lbl">{t('statWakes')}</span>
              </div>
            </div>
            {snapshot?.treeSourceLabel && snapshot.treeSourceLabel !== 'none' && (
              <div className="th-node-meta">
                {`${t('treeSource')}: ${snapshot.treeSourceLabel}`}
              </div>
            )}
            {(snapshot?.tree.length ?? 0) === 0 ? (
              <div className="th-empty">{t('treeEmpty')}</div>
            ) : (
              snapshot!.tree.map(node => (
                <TreeNodeBranch key={node.id} node={node} matchedSet={matchedSet} t={t} />
              ))
            )}
          </>
        )}

        {tab === 'blackboard' && (
          <>
            <div>
              <div className="th-field-label">{t('sectionBlackboard')}</div>
              {(snapshot?.blackboard.entries.length ?? 0) === 0 ? (
                <div className="th-empty">{t('blackboardEmpty')}</div>
              ) : (
                snapshot!.blackboard.entries.map(item => (
                  <div className="th-kv-row" key={`${item.source}:${item.key}`}>
                    <span className="th-kv-key">{item.key}</span>
                    <span className="th-kv-val">{typeof item.value === 'string' ? item.value : JSON.stringify(item.value)}</span>
                  </div>
                ))
              )}
            </div>

            <div>
              <div className="th-field-label">{t('workersTitle')}</div>
              {(snapshot?.blackboard.activeWorkers.length ?? 0) === 0 ? (
                <div className="th-empty">{t('workersEmpty')}</div>
              ) : (
                <div className="th-meta-strip">
                  {snapshot!.blackboard.activeWorkers.map(worker => (
                    <span className="th-badge" key={worker}>{worker}</span>
                  ))}
                </div>
              )}
            </div>

            <div>
              <div className="th-field-label">{t('recentWakesTitle')}</div>
              {(snapshot?.blackboard.recentWakes.length ?? 0) === 0 ? (
                <div className="th-empty">{t('recentWakesEmpty')}</div>
              ) : (
                snapshot!.blackboard.recentWakes.map((wake, idx) => (
                  <div className="th-card-item" key={`${String(wake.at)}-${String(idx)}`}>
                    <div className="th-node-head">
                      <span className="th-badge" data-tone="wake">{wake.trigger ?? 'wake'}</span>
                    </div>
                    <div className="th-node-meta">{wake.summary}</div>
                  </div>
                ))
              )}
            </div>

            {bridge && (
              <div className="th-field">
                <div className="th-field-label">{t('setupTitle')}</div>
                {!daemon?.online && (
                  <>
                    <div className="th-node-meta">{t('setupStartHint')}</div>
                    <pre className="th-pre">{daemon?.startGuidance ?? 'python3 -m harness.host.server'}</pre>
                  </>
                )}
                <div className="th-node-meta">{t('setupProfileHint')}</div>
                <pre className="th-pre">{bridge.profileSnippetYaml}</pre>
                <div>
                  <Button variant="outline" size="sm" onClick={handleCopySnippet}>
                    {copied ? t('copied') : t('copySnippet')}
                  </Button>
                </div>
              </div>
            )}
          </>
        )}

        {tab === 'dryrun' && (
          <>
            <div className="th-field">
              <label className="th-field-label" htmlFor="th-dry-event">{t('dryRunEventLabel')}</label>
              <Input
                id="th-dry-event"
                value={dryEvent}
                onChange={(e: { target: { value: string } }) => setDryEvent(e.target.value)}
              />
            </div>
            <div className="th-field">
              <label className="th-field-label" htmlFor="th-dry-facts">{t('dryRunFactsLabel')}</label>
              <textarea
                id="th-dry-facts"
                className="th-textarea"
                value={dryFacts}
                onChange={e => setDryFacts(e.target.value)}
              />
            </div>
            <div>
              <Button variant="outline" size="sm" disabled={dryRunning} onClick={() => { void handleRunDryRun() }}>
                {dryRunning ? t('dryRunRunning') : t('dryRunSubmit')}
              </Button>
            </div>
            {dryError && <div className="th-error">{dryError}</div>}
            {dryResult && (
              <div className="th-card-item">
                <div className="th-node-head">
                  <span className="th-badge" data-tone={dryResult.wouldWakeModel ? 'wake' : 'local'}>
                    {dryResult.wouldWakeModel ? t('dryRunResultWake') : t('dryRunResultLocal')}
                  </span>
                  <span className="th-badge">{dryResult.engine}</span>
                </div>
                <div className="th-node-meta">
                  {`${t('dryRunMatchedPath')}: ${dryResult.matchedPath.length > 0 ? dryResult.matchedPath.join(' → ') : '—'}`}
                </div>
                <div className="th-node-meta">
                  {`${t('dryRunAction')}: ${dryResult.action.kind} (${dryResult.action.detail})`}
                </div>
                <div className="th-node-meta">{dryResult.explanation}</div>
              </div>
            )}
          </>
        )}

        {tab === 'policies' && (
          <>
            {govMessage && <div className="th-notice">{govMessage}</div>}
            <div>
              <div className="th-field-label">{t('candidatesTitle')}</div>
              {(snapshot?.candidates.length ?? 0) === 0 ? (
                <div className="th-empty">{t('candidatesEmpty')}</div>
              ) : (
                snapshot!.candidates.map(cand => (
                  <div className="th-card-item" key={cand.id}>
                    <div className="th-node-head">
                      <span className="th-node-name">{cand.name}</span>
                      <span className="th-badge" data-tone="candidate">{cand.section}</span>
                      {cand.replayPrecision !== undefined && (
                        <span className="th-badge">{`${Math.round(cand.replayPrecision * 100)}%`}</span>
                      )}
                    </div>
                    <div className="th-node-meta">{cand.summary}</div>
                    {cand.previewDiff && <pre className="th-pre">{cand.previewDiff}</pre>}
                    {cand.section === 'tree' && (
                      <div className="th-card-actions">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => { void handleCandidateDecision(cand.id, 'promoteCandidate') }}
                        >
                          {t('promote')}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => { void handleCandidateDecision(cand.id, 'rejectCandidate') }}
                        >
                          {t('reject')}
                        </Button>
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>

            <div>
              <div className="th-field-label">{t('libraryTitle')}</div>
              {(snapshot?.libraryEntries.length ?? 0) === 0 ? (
                <div className="th-empty">{t('libraryEmpty')}</div>
              ) : (
                snapshot!.libraryEntries.map(entry => (
                  <div className="th-card-item" key={entry.id}>
                    <div className="th-node-head">
                      <span className="th-node-name">{entry.name}</span>
                      <span className="th-badge">{entry.section}</span>
                      <span className="th-badge" data-tone={entry.evidence === 'validated' ? 'validated' : undefined}>
                        {entry.evidence}
                      </span>
                    </div>
                    <div className="th-node-meta">
                      {entry.summary}
                      {(entry.testRuns !== undefined || entry.uses !== undefined) && (
                        ` · tests: ${String(entry.testRuns ?? 0)}, uses: ${String(entry.uses ?? 0)}`
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
