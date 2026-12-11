/**
 * Unified behavior-tree parser, workspace asset reader, and 0-Token Dry-Run
 * evaluator for `dsh-the-harness`.
 *
 * Supports three live & offline sources:
 * 1. Upstream `harness 0.87+` live `reflexes` span notes and trace events
 *    (`REFLEX_ACTED`, `REFLEX_FAILED`, `REACTIVE_FAULT`, `model_request`).
 * 2. Extension frames forwarded in memory from `acpSessions.onExtension`.
 * 3. Workspace Git-backed `tree/*.json` (or `.harness/tree/*.json`),
 *    `SKILL.md` CDL (`achieves`/`check`), and `decision-trace.jsonl`.
 *
 * Pure read-only evaluation on Dry-Run: zero I/O, zero model calls, zero side effects.
 *
 * @module @miorin/dsh-the-harness/tree-inspector
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import type { HarnessLibraryEntryRecord, HarnessTraceRecord } from './harness-adapter.js'
import type {
  HarnessBlackboardEntry,
  HarnessDryRunRequest,
  HarnessDryRunResult,
  HarnessEvidenceGrade,
  HarnessNodeCdl,
  HarnessNodeKind,
  HarnessPolicyCandidateView,
  HarnessTreeActionKind,
  HarnessTreeNodeView,
  HarnessWakeEventSummary,
} from './protocol.js'

const MAX_FILE_BYTES = 256 * 1024

interface MutableTreeNode {
  id: string
  path: string
  name: string
  kind: HarnessNodeKind
  when: string
  action: string
  about?: string
  started: boolean
  holds?: boolean
  running?: boolean
  triggeredCount: number
  absorbedCount: number
  wakeCount: number
  failedCount: number
  evidence: HarnessEvidenceGrade
  source: HarnessTreeNodeView['source']
  cdl?: HarnessNodeCdl
  rawWhenPredicate?: unknown
  rawActionKind?: HarnessTreeActionKind
  children: MutableTreeNode[]
}

export interface ParsedTreeBundle {
  readonly nodes: readonly HarnessTreeNodeView[]
  readonly rawNodes: readonly MutableTreeNode[]
  readonly absorbedZeroToken: number
  readonly modelWakes: number
  readonly blackboardEntries: readonly HarnessBlackboardEntry[]
  readonly recentWakes: readonly HarnessWakeEventSummary[]
  readonly activeWorkers: readonly string[]
  readonly workspaceCandidates: readonly HarnessPolicyCandidateView[]
  readonly sourceLabel: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readBounded(filePath: string): string | undefined {
  try {
    const info = statSync(filePath)
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return undefined
    return readFileSync(filePath, 'utf8')
  } catch {
    return undefined
  }
}

function parseIntMatch(text: string, pattern: RegExp): number {
  const m = pattern.exec(text)
  return m ? Number(m[1]) || 0 : 0
}

/**
 * Parse a `harness 0.87.0` `Reflexes.digest()` map (`{ "parent/child": "began 3, did its work 3..." }`)
 * into a hierarchical tree of `MutableTreeNode`s.
 */
export function parseReflexDigestMap(
  digest: Readonly<Record<string, string>>,
  source: 'session-host' | 'extension' = 'session-host',
): MutableTreeNode[] {
  const roots: MutableTreeNode[] = []
  const byPath = new Map<string, MutableTreeNode>()

  const entries = Object.entries(digest).sort(([a], [b]) => a.split('/').length - b.split('/').length)
  for (const [rawPath, summary] of entries) {
    const path = rawPath.trim()
    if (path === '') continue
    const parts = path.split('/').filter(Boolean)
    const name = parts.at(-1) ?? path
    const parentPath = parts.length > 1 ? parts.slice(0, -1).join('/') : undefined

    const stopped = /not started/i.test(summary)
    const running = /runs now/i.test(summary)
    const eventMatch = /answers the event\s+([A-Za-z0-9_.-]+)/i.exec(summary)
    const tellsMatch = /tells you\s+([A-Za-z0-9_.-]+)/i.exec(summary)
    const endsMatch = /ends what runs/i.test(summary)
    const began = parseIntMatch(summary, /began\s+(\d+)/i)
    const did = parseIntMatch(summary, /did its work\s+(\d+)/i)
    const didNot = parseIntMatch(summary, /did not\s+(\d+)/i)
    const times = parseIntMatch(summary, /(\d+)\s+times/i)

    const triggeredCount = Math.max(began, times)
    let rawActionKind: HarnessTreeActionKind = 'skill'
    let actionLabel = summary
    let absorbedCount = did
    let wakeCount = 0

    if (endsMatch && !tellsMatch) {
      rawActionKind = 'stop'
      actionLabel = 'stop'
      absorbedCount = times
    } else if (tellsMatch) {
      rawActionKind = 'wake'
      actionLabel = `wake(${tellsMatch[1]})`
      wakeCount = times
      absorbedCount = 0
    } else if (stopped) {
      rawActionKind = 'nothing'
      actionLabel = 'inactive'
    } else if (eventMatch) {
      rawActionKind = 'skill'
      actionLabel = `handle(${eventMatch[1]})`
      absorbedCount = Math.max(did, began)
    }

    const node: MutableTreeNode = {
      id: `${source}:${path}`,
      path,
      name,
      kind: 'reflex',
      when: eventMatch ? `event:${eventMatch[1]}` : 'condition(view)',
      action: actionLabel,
      about: summary,
      started: !stopped,
      running,
      triggeredCount,
      absorbedCount,
      wakeCount,
      failedCount: didNot,
      evidence: 'live',
      source,
      rawActionKind,
      children: [],
    }
    byPath.set(path, node)
    const parent = parentPath !== undefined ? byPath.get(parentPath) : undefined
    if (parent !== undefined) {
      parent.children.push(node)
    } else {
      roots.push(node)
    }
  }
  return roots
}

/** Extract latest `reflexes` snapshot, hit counters, wakes, and blackboard facts from `harness` trace records. */
export function extractFromTraceRecords(records: readonly HarnessTraceRecord[]): {
  readonly nodes: MutableTreeNode[]
  readonly absorbedZeroToken: number
  readonly modelWakes: number
  readonly blackboard: HarnessBlackboardEntry[]
  readonly recentWakes: HarnessWakeEventSummary[]
  readonly activeWorkers: string[]
} {
  let latestDigest: Record<string, string> | undefined
  let reflexActed = 0
  let reflexFailed = 0
  let modelCalls = 0
  const blackboard: HarnessBlackboardEntry[] = []
  const recentWakes: HarnessWakeEventSummary[] = []
  const workers = new Set<string>()

  for (const record of records) {
    const kind = typeof record.event === 'string'
      ? record.event
      : typeof record.kind === 'string'
        ? record.kind
        : ''
    const note = typeof record.note === 'string' ? record.note : typeof record.name === 'string' ? record.name : ''
    const ts = typeof record.ts === 'number'
      ? record.ts
      : typeof record.timestamp === 'number'
        ? record.timestamp
        : Date.now()

    if ((kind === 'note' || note === 'reflexes') && isRecord(record.nodes)) {
      const next: Record<string, string> = {}
      for (const [k, v] of Object.entries(record.nodes)) {
        if (typeof v === 'string') next[k] = v
      }
      latestDigest = next
    } else if (kind === 'REFLEX_ACTED' || kind === 'reflex_acted') {
      reflexActed += 1
    } else if (kind === 'REFLEX_FAILED' || kind === 'reflex_failed' || kind === 'REACTIVE_FAULT') {
      reflexFailed += 1
      recentWakes.push({
        at: ts,
        trigger: typeof record.source === 'string' ? record.source : kind,
        summary: typeof record.text === 'string' && record.text.trim() !== ''
          ? record.text.trim()
          : `${kind} escalated to model`,
      })
    } else if (kind === 'model_request') {
      modelCalls += 1
      const reason = typeof record.reason === 'string' ? record.reason : undefined
      if (reason && /reflex|wake|event/i.test(reason)) {
        recentWakes.push({
          at: ts,
          trigger: reason,
          summary: `Model call (${reason})`,
        })
      }
    } else if (kind === 'environment_acquired' || kind === 'worker_started') {
      const label = typeof record.label === 'string'
        ? record.label
        : typeof record.workspace === 'string'
          ? record.workspace
          : undefined
      if (label) workers.add(label)
    }

    if (isRecord(record.blackboard)) {
      for (const [k, v] of Object.entries(record.blackboard)) {
        blackboard.push({ key: k, value: v, source: 'trace', updatedAt: ts })
      }
    }
  }

  const nodes = latestDigest !== undefined ? parseReflexDigestMap(latestDigest, 'session-host') : []
  const nodeAbsorbed = sumTree(nodes, n => n.absorbedCount)
  const nodeWakes = sumTree(nodes, n => n.wakeCount)
  if (reflexFailed > 0) {
    blackboard.push({ key: 'reflex.failures', value: reflexFailed, source: 'trace' })
  }
  if (modelCalls > 0) {
    blackboard.push({ key: 'session.modelCalls', value: modelCalls, source: 'trace' })
  }
  return {
    nodes,
    absorbedZeroToken: Math.max(reflexActed, nodeAbsorbed),
    modelWakes: Math.max(nodeWakes, recentWakes.length),
    blackboard,
    recentWakes: recentWakes.slice(-10).reverse(),
    activeWorkers: [...workers],
  }
}

function normalizeNodeKind(raw: unknown): HarnessNodeKind {
  const lower = typeof raw === 'string' ? raw.toLowerCase() : ''
  if (lower === 'selector' || lower === 'sequence' || lower === 'parallel' || lower === 'decorator' || lower === 'reflex') {
    return lower
  }
  return 'leaf'
}

function normalizeActionKind(raw: unknown): HarnessTreeActionKind {
  const lower = typeof raw === 'string' ? raw.toLowerCase() : ''
  if (lower === 'nothing' || lower === 'inject' || lower === 'skill' || lower === 'wake' || lower === 'stop' || lower === 'remind') {
    return lower
  }
  return 'nothing'
}

function normalizeEvidence(raw: unknown): HarnessEvidenceGrade {
  if (raw === 'validated' || raw === 'replayed' || raw === 'provisional' || raw === 'live') return raw
  return 'provisional'
}

function parseWorkspaceNode(
  raw: Record<string, unknown>,
  parentPath: string,
  index: number,
  cdlBySkill: ReadonlyMap<string, HarnessNodeCdl>,
): MutableTreeNode {
  const name = typeof raw.name === 'string' && raw.name.trim() !== ''
    ? raw.name.trim()
    : typeof raw.id === 'string' && raw.id.trim() !== ''
      ? raw.id.trim()
      : `node-${String(index + 1)}`
  const path = parentPath === '' ? name : `${parentPath}/${name}`
  const id = typeof raw.id === 'string' && raw.id.trim() !== '' ? raw.id.trim() : `ws:${path}`
  const kind = normalizeNodeKind(raw.kind ?? raw.type)
  const rawActionObj = isRecord(raw.action) ? raw.action : undefined
  const rawActionKind = normalizeActionKind(rawActionObj?.kind ?? rawActionObj?.type ?? raw.action ?? raw.do)
  const actionDetail = typeof rawActionObj?.target === 'string'
    ? `${rawActionKind}(${rawActionObj.target})`
    : typeof rawActionObj?.skill === 'string'
      ? `${rawActionKind}(${rawActionObj.skill})`
      : typeof rawActionObj?.message === 'string'
        ? `${rawActionKind}: ${rawActionObj.message}`
        : typeof raw.action === 'string'
          ? raw.action
          : typeof raw.do === 'string'
            ? raw.do
            : kind === 'selector' || kind === 'sequence' || kind === 'parallel'
              ? kind
              : rawActionKind

  const whenLabel = typeof raw.when === 'string'
    ? raw.when
    : isRecord(raw.when)
      ? JSON.stringify(raw.when)
      : typeof raw.event === 'string'
        ? `event:${raw.event}`
        : 'always'

  const skillRef = typeof rawActionObj?.skill === 'string'
    ? rawActionObj.skill
    : typeof raw.skill === 'string'
      ? raw.skill
      : undefined
  const inlineCdl = isRecord(raw.cdl)
    ? {
        ...typeof raw.cdl.achieves === 'string' ? { achieves: raw.cdl.achieves } : {},
        ...typeof raw.cdl.check === 'string' ? { check: raw.cdl.check } : {},
      }
    : undefined
  const cdl = inlineCdl ?? (skillRef !== undefined ? cdlBySkill.get(skillRef) : undefined)

  const rawChildren = Array.isArray(raw.children)
    ? raw.children
    : Array.isArray(raw.nodes)
      ? raw.nodes
      : []
  const children = rawChildren
    .filter(isRecord)
    .map((child, idx) => parseWorkspaceNode(child, path, idx, cdlBySkill))

  return {
    id,
    path,
    name,
    kind,
    when: whenLabel,
    action: actionDetail,
    ...typeof raw.about === 'string' ? { about: raw.about } : typeof raw.description === 'string' ? { about: raw.description } : {},
    started: raw.enabled !== false && raw.started !== false && raw.shadow !== true,
    triggeredCount: typeof raw.hits === 'number' ? raw.hits : 0,
    absorbedCount: typeof raw.absorbed === 'number' ? raw.absorbed : 0,
    wakeCount: typeof raw.wakes === 'number' ? raw.wakes : 0,
    failedCount: typeof raw.failures === 'number' ? raw.failures : 0,
    evidence: normalizeEvidence(raw.evidence),
    source: 'workspace-tree',
    ...cdl !== undefined && (cdl.achieves !== undefined || cdl.check !== undefined) ? { cdl } : {},
    rawWhenPredicate: raw.when ?? (typeof raw.event === 'string' ? { event: raw.event } : undefined),
    rawActionKind,
    children,
  }
}

/** Parse lightweight CDL `achieves` / `check` lines from `SKILL.md` files under a workspace. */
function readWorkspaceSkillCdl(cwd: string): Map<string, HarnessNodeCdl> {
  const out = new Map<string, HarnessNodeCdl>()
  const candidates = [
    join(cwd, 'SKILL.md'),
    join(cwd, 'skills'),
    join(cwd, '.harness', 'skills'),
  ]
  const parseSkillMd = (skillName: string, filePath: string): void => {
    const text = readBounded(filePath)
    if (text === undefined) return
    const achieves = /^\s*achieves\s*:\s*(.+)$/im.exec(text)?.[1]?.trim()
    const check = /^\s*check\s*:\s*(.+)$/im.exec(text)?.[1]?.trim()
    if (achieves !== undefined || check !== undefined) {
      out.set(skillName, {
        ...achieves === undefined ? {} : { achieves },
        ...check === undefined ? {} : { check },
      })
    }
  }
  if (existsSync(candidates[0]!)) parseSkillMd(basename(cwd), candidates[0]!)
  for (const dir of candidates.slice(1)) {
    if (!existsSync(dir)) continue
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const md = join(dir, entry.name, 'SKILL.md')
          if (existsSync(md)) parseSkillMd(entry.name, md)
        } else if (entry.name.endsWith('.md')) {
          parseSkillMd(basename(entry.name, '.md'), join(dir, entry.name))
        }
      }
    } catch {
      // Ignore unreadable skill directories.
    }
  }
  return out
}

/** Load Git-backed workspace `tree/*.json` (or `.harness/tree/*.json`), candidates, and `decision-trace.jsonl`. */
export function readWorkspaceTreeAssets(cwd: string | undefined): {
  readonly nodes: MutableTreeNode[]
  readonly candidates: HarnessPolicyCandidateView[]
  readonly blackboard: HarnessBlackboardEntry[]
  readonly traceAbsorbed: number
  readonly traceWakes: number
  readonly treeDir?: string
} {
  if (cwd === undefined || cwd.trim() === '' || !existsSync(cwd)) {
    return { nodes: [], candidates: [], blackboard: [], traceAbsorbed: 0, traceWakes: 0 }
  }
  const treeDir = [join(cwd, 'tree'), join(cwd, '.harness', 'tree')].find(dir => existsSync(dir))
  const cdlMap = readWorkspaceSkillCdl(cwd)
  const nodes: MutableTreeNode[] = []
  const candidates: HarnessPolicyCandidateView[] = []
  const blackboard: HarnessBlackboardEntry[] = []

  if (treeDir !== undefined) {
    try {
      const files = readdirSync(treeDir).filter(f => f.endsWith('.json')).sort()
      for (const file of files.slice(0, 30)) {
        const full = join(treeDir, file)
        const text = readBounded(full)
        if (text === undefined) continue
        try {
          const parsed = JSON.parse(text) as unknown
          if (isRecord(parsed)) {
            if (Array.isArray(parsed.children) || Array.isArray(parsed.nodes) || typeof parsed.kind === 'string' || typeof parsed.type === 'string') {
              nodes.push(parseWorkspaceNode(parsed, '', nodes.length, cdlMap))
            } else if (isRecord(parsed.root)) {
              nodes.push(parseWorkspaceNode(parsed.root, '', nodes.length, cdlMap))
            }
          }
        } catch {
          // Skip malformed tree JSON files.
        }
      }
      const candDir = join(treeDir, 'candidates')
      if (existsSync(candDir)) {
        for (const file of readdirSync(candDir).filter(f => f.endsWith('.json')).sort().slice(0, 30)) {
          const full = join(candDir, file)
          const text = readBounded(full)
          if (text === undefined) continue
          let summary = `Candidate tree branch: ${file}`
          let replayPrecision: number | undefined
          try {
            const parsed = JSON.parse(text) as unknown
            if (isRecord(parsed)) {
              if (typeof parsed.summary === 'string' && parsed.summary.trim() !== '') summary = parsed.summary.trim()
              else if (typeof parsed.name === 'string') summary = `Branch "${parsed.name}"`
              if (typeof parsed.replayPrecision === 'number') replayPrecision = parsed.replayPrecision
            }
          } catch {
            // Keep raw text preview.
          }
          candidates.push({
            id: basename(file, '.json'),
            name: basename(file, '.json'),
            section: 'tree',
            evidence: 'candidate',
            ...replayPrecision === undefined ? {} : { replayPrecision },
            filePath: full,
            summary,
            previewDiff: text.slice(0, 1_500),
          })
        }
      }
    } catch {
      // Ignore unreadable tree directories.
    }
  }

  let traceAbsorbed = 0
  let traceWakes = 0
  const tracePath = [join(cwd, 'decision-trace.jsonl'), join(cwd, '.harness', 'decision-trace.jsonl')].find(p => existsSync(p))
  if (tracePath !== undefined) {
    const text = readBounded(tracePath)
    if (text !== undefined) {
      const lines = text.split(/\r?\n/).filter(Boolean).slice(-200)
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as unknown
          if (!isRecord(parsed)) continue
          const action = typeof parsed.action === 'string'
            ? parsed.action
            : isRecord(parsed.action) && typeof parsed.action.kind === 'string'
              ? parsed.action.kind
              : ''
          if (action === 'wake') traceWakes += 1
          else if (action !== '') traceAbsorbed += 1
        } catch {
          // Skip malformed lines.
        }
      }
      blackboard.push({
        key: 'workspace.decisionTraceEntries',
        value: lines.length,
        source: 'workspace',
      })
    }
  }

  return {
    nodes,
    candidates,
    blackboard,
    traceAbsorbed,
    traceWakes,
    ...treeDir === undefined ? {} : { treeDir },
  }
}

/** Combine trace, extension, library, and workspace sources into a single inspector bundle. */
export function buildTreeBundle(input: {
  readonly traceRecords?: readonly HarnessTraceRecord[]
  readonly extensionDigest?: Readonly<Record<string, string>>
  readonly extensionBlackboard?: readonly HarnessBlackboardEntry[]
  readonly extensionWakes?: readonly HarnessWakeEventSummary[]
  readonly libraries?: readonly HarnessLibraryEntryRecord[]
  readonly cwd?: string
}): ParsedTreeBundle {
  const fromTrace = extractFromTraceRecords(input.traceRecords ?? [])
  const fromExtension = input.extensionDigest !== undefined
    ? parseReflexDigestMap(input.extensionDigest, 'extension')
    : []
  const fromWorkspace = readWorkspaceTreeAssets(input.cwd)
  const fromReactiveLibs: MutableTreeNode[] = (input.libraries ?? [])
    .filter(item => item.section === 'reactive' && item.evidence !== 'candidate')
    .map(item => ({
      id: `library:${item.library}/${item.name}`,
      path: `${item.library}/${item.name}`,
      name: item.name,
      kind: 'reflex',
      when: 'library(reactive)',
      action: item.summary,
      about: item.contentPreview,
      started: true,
      triggeredCount: item.uses ?? 0,
      absorbedCount: item.uses ?? 0,
      wakeCount: 0,
      failedCount: 0,
      evidence: item.evidence === 'candidate' ? 'provisional' : item.evidence,
      source: 'library',
      rawActionKind: 'skill',
      children: [],
    }))

  let rawNodes: MutableTreeNode[] = []
  let sourceLabel = 'none'
  if (fromExtension.length > 0) {
    rawNodes = [...fromExtension, ...fromWorkspace.nodes]
    sourceLabel = fromWorkspace.nodes.length > 0 ? 'extension + workspace' : 'acp-extension'
  } else if (fromTrace.nodes.length > 0) {
    rawNodes = [...fromTrace.nodes, ...fromWorkspace.nodes]
    sourceLabel = fromWorkspace.nodes.length > 0 ? 'session-host + workspace' : 'session-host'
  } else if (fromWorkspace.nodes.length > 0) {
    rawNodes = [...fromWorkspace.nodes]
    sourceLabel = 'workspace-tree'
  } else if (fromReactiveLibs.length > 0) {
    rawNodes = [...fromReactiveLibs]
    sourceLabel = 'library'
  }

  const blackboardEntries: HarnessBlackboardEntry[] = [
    ...(input.extensionBlackboard ?? []),
    ...fromTrace.blackboard,
    ...fromWorkspace.blackboard,
  ]
  const recentWakes = [
    ...(input.extensionWakes ?? []),
    ...fromTrace.recentWakes,
  ].sort((a, b) => b.at - a.at).slice(0, 12)

  const absorbedZeroToken = fromTrace.absorbedZeroToken + fromWorkspace.traceAbsorbed + sumTree(fromExtension, n => n.absorbedCount)
  const modelWakes = fromTrace.modelWakes + fromWorkspace.traceWakes + sumTree(fromExtension, n => n.wakeCount)

  return {
    nodes: rawNodes.map(stripInternalNode),
    rawNodes,
    absorbedZeroToken,
    modelWakes,
    blackboardEntries,
    recentWakes,
    activeWorkers: fromTrace.activeWorkers,
    workspaceCandidates: fromWorkspace.candidates,
    sourceLabel,
  }
}

function stripInternalNode(node: MutableTreeNode): HarnessTreeNodeView {
  return {
    id: node.id,
    path: node.path,
    name: node.name,
    kind: node.kind,
    when: node.when,
    action: node.action,
    ...node.about === undefined ? {} : { about: node.about },
    started: node.started,
    ...node.holds === undefined ? {} : { holds: node.holds },
    ...node.running === undefined ? {} : { running: node.running },
    triggeredCount: node.triggeredCount,
    absorbedCount: node.absorbedCount,
    wakeCount: node.wakeCount,
    failedCount: node.failedCount,
    evidence: node.evidence,
    source: node.source,
    ...node.cdl === undefined ? {} : { cdl: node.cdl },
    children: node.children.map(stripInternalNode),
  }
}

function sumTree(nodes: readonly MutableTreeNode[], pick: (n: MutableTreeNode) => number): number {
  let total = 0
  for (const node of nodes) {
    total += pick(node)
    total += sumTree(node.children, pick)
  }
  return total
}

function matchesCondition(node: MutableTreeNode, event: string, facts: Readonly<Record<string, unknown>>): boolean {
  const pred = node.rawWhenPredicate
  if (isRecord(pred)) {
    if (typeof pred.event === 'string' && pred.event !== '*' && pred.event !== event) return false
    if (isRecord(pred.facts)) {
      for (const [k, expected] of Object.entries(pred.facts)) {
        if (facts[k] !== expected) return false
      }
    }
    if (typeof pred.factEquals === 'string') {
      const [key, val] = pred.factEquals.split('=', 2)
      if (key && String(facts[key]) !== val) return false
    }
    return true
  }
  const when = node.when.trim()
  if (when === '' || when === 'always' || when === '*') return true
  if (when.startsWith('event:')) {
    const target = when.slice(6).trim()
    return target === '*' || target === event
  }
  if (when.includes('=')) {
    const [key, expected] = when.split('=', 2)
    if (key && expected !== undefined) {
      return String(facts[key.trim()]) === expected.trim()
    }
  }
  // Match by event name substring against reflex node name or description for live digests.
  return node.name.toLowerCase() === event.toLowerCase()
    || (facts[node.name] === true)
    || (facts.matchNode === node.path || facts.matchNode === node.name)
}

interface EvalOutcome {
  readonly matched: boolean
  readonly matchedPath: string[]
  readonly visitedIds: string[]
  readonly actionKind: HarnessTreeActionKind
  readonly actionDetail: string
}

function evaluateNode(node: MutableTreeNode, event: string, facts: Readonly<Record<string, unknown>>): EvalOutcome {
  if (!node.started) {
    return { matched: false, matchedPath: [], visitedIds: [node.id], actionKind: 'nothing', actionDetail: 'inactive' }
  }
  const visited: string[] = [node.id]
  if (node.kind === 'selector') {
    if (!matchesCondition(node, event, facts)) {
      return { matched: false, matchedPath: [], visitedIds: visited, actionKind: 'nothing', actionDetail: 'guard false' }
    }
    for (const child of node.children) {
      const res = evaluateNode(child, event, facts)
      visited.push(...res.visitedIds)
      if (res.matched) {
        return {
          matched: true,
          matchedPath: [node.path, ...res.matchedPath],
          visitedIds: visited,
          actionKind: res.actionKind,
          actionDetail: res.actionDetail,
        }
      }
    }
    return { matched: false, matchedPath: [], visitedIds: visited, actionKind: 'nothing', actionDetail: 'no child matched' }
  }

  if (node.kind === 'sequence') {
    if (!matchesCondition(node, event, facts)) {
      return { matched: false, matchedPath: [], visitedIds: visited, actionKind: 'nothing', actionDetail: 'guard false' }
    }
    const matchedPath: string[] = [node.path]
    let lastKind: HarnessTreeActionKind = node.rawActionKind ?? 'nothing'
    let lastDetail = node.action
    for (const child of node.children) {
      const res = evaluateNode(child, event, facts)
      visited.push(...res.visitedIds)
      if (!res.matched) {
        return { matched: false, matchedPath: [], visitedIds: visited, actionKind: 'nothing', actionDetail: 'sequence halted' }
      }
      matchedPath.push(...res.matchedPath)
      lastKind = res.actionKind
      lastDetail = res.actionDetail
    }
    return { matched: true, matchedPath, visitedIds: visited, actionKind: lastKind, actionDetail: lastDetail }
  }

  // Reflex or leaf node: check condition, then children (selector semantics in harness/runtime/reactive/tree.py), then self.
  if (!matchesCondition(node, event, facts)) {
    return { matched: false, matchedPath: [], visitedIds: visited, actionKind: 'nothing', actionDetail: 'condition false' }
  }
  for (const child of node.children) {
    const res = evaluateNode(child, event, facts)
    visited.push(...res.visitedIds)
    if (res.matched) {
      return {
        matched: true,
        matchedPath: [node.path, ...res.matchedPath],
        visitedIds: visited,
        actionKind: res.actionKind,
        actionDetail: res.actionDetail,
      }
    }
  }
  const kind = node.rawActionKind ?? 'nothing'
  return {
    matched: true,
    matchedPath: [node.path],
    visitedIds: visited,
    actionKind: kind,
    actionDetail: node.action,
  }
}

/**
 * Pure 0-Token, zero-side-effect Dry-Run evaluator over the active tree bundle.
 * Returns matched path, visited node IDs, predicted primitive, and whether the model wakes.
 */
export function runDryRunEvaluation(bundle: ParsedTreeBundle, request: HarnessDryRunRequest): HarnessDryRunResult {
  const event = request.event.trim()
  const facts = request.facts
  const engine: HarnessDryRunResult['engine'] = bundle.sourceLabel.includes('workspace')
    ? 'workspace-tree'
    : 'reflex-evaluator'

  if (bundle.rawNodes.length === 0) {
    return {
      ok: true,
      engine,
      matchedPath: [],
      visitedIds: [],
      action: { kind: 'nothing', detail: 'Reflex tree is empty; no local reflex matched' },
      wouldWakeModel: false,
      explanation: `No active tree nodes loaded for event "${event}".`,
    }
  }

  const visited: string[] = []
  for (const root of bundle.rawNodes) {
    const res = evaluateNode(root, event, facts)
    visited.push(...res.visitedIds)
    if (res.matched) {
      const wouldWakeModel = res.actionKind === 'wake'
      return {
        ok: true,
        engine,
        matchedPath: res.matchedPath,
        visitedIds: visited,
        action: { kind: res.actionKind, detail: res.actionDetail },
        wouldWakeModel,
        explanation: wouldWakeModel
          ? `Matched ${res.matchedPath.join(' -> ')} and escalated via wake (${res.actionDetail}).`
          : `Absorbed locally at 0-Token via ${res.matchedPath.join(' -> ')} -> ${res.actionKind} (${res.actionDetail}).`,
      }
    }
  }

  return {
    ok: true,
    engine,
    matchedPath: [],
    visitedIds: visited,
    action: { kind: 'nothing', detail: 'tree miss (no branch matched)' },
    wouldWakeModel: false,
    explanation: `Evaluated ${String(visited.length)} node(s) for "${event}"; no branch matched.`,
  }
}

/**
 * Human-only workspace governance helper: promote or reject a candidate JSON file
 * strictly inside `<cwd>/tree/candidates/` (or `<cwd>/.harness/tree/candidates/`).
 * Rejects path traversal outside the workspace tree directory.
 */
export function applyWorkspaceCandidateAction(
  cwd: string,
  candidateId: string,
  mode: 'promote' | 'reject',
): { readonly ok: true; readonly targetPath: string; readonly message: string } {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(candidateId)) {
    throw new Error(`invalid candidateId "${candidateId}"`)
  }
  const treeDir = [join(cwd, 'tree'), join(cwd, '.harness', 'tree')].find(dir => existsSync(join(dir, 'candidates')))
  if (treeDir === undefined) {
    throw new Error('no workspace tree/candidates directory found')
  }
  const candDir = resolve(treeDir, 'candidates')
  const sourcePath = resolve(candDir, `${candidateId}.json`)
  const rel = relative(candDir, sourcePath)
  if (rel.startsWith('..') || rel.includes('/') || rel.includes('\\') || !existsSync(sourcePath)) {
    throw new Error(`candidate "${candidateId}" was not found under ${candDir}`)
  }
  if (mode === 'promote') {
    const raw = readFileSync(sourcePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed)) throw new Error('candidate file must contain a JSON object')
    const promoted = { ...parsed, evidence: 'validated', enabled: true }
    const destPath = resolve(treeDir, `${candidateId}.json`)
    writeFileSync(destPath, `${JSON.stringify(promoted, null, 2)}\n`, 'utf8')
    const archiveDir = resolve(candDir, '.promoted')
    mkdirSync(archiveDir, { recursive: true })
    renameSync(sourcePath, resolve(archiveDir, `${candidateId}.json`))
    return {
      ok: true,
      targetPath: destPath,
      message: `Promoted candidate "${candidateId}" into ${relative(cwd, destPath)}`,
    }
  }
  const rejectedDir = resolve(candDir, '.rejected')
  mkdirSync(rejectedDir, { recursive: true })
  const destPath = resolve(rejectedDir, `${candidateId}.json`)
  renameSync(sourcePath, destPath)
  return {
    ok: true,
    targetPath: destPath,
    message: `Archived rejected candidate "${candidateId}"`,
  }
}
