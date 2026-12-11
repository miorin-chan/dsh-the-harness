import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  applyWorkspaceCandidateAction,
  buildTreeBundle,
  parseReflexDigestMap,
  runDryRunEvaluation,
} from '../lib/tree-inspector.js'

test('parseReflexDigestMap builds nested reflex hierarchy with local-absorption vs wake counters', () => {
  const roots = parseReflexDigestMap({
    watch_ci: 'began 5, did its work 4, did not 1',
    'watch_ci/escalate_red': 'tells you CI_RED and ends what runs; 2 times',
    idle_check: 'not started',
    'event_guard': 'answers the event FILE_CHANGED; began 3',
  })

  assert.equal(roots.length, 3)
  const watch = roots.find(n => n.name === 'watch_ci')!
  assert.equal(watch.absorbedCount, 4)
  assert.equal(watch.failedCount, 1)
  assert.equal(watch.children.length, 1)
  assert.equal(watch.children[0]?.name, 'escalate_red')
  assert.equal(watch.children[0]?.wakeCount, 2)

  const idle = roots.find(n => n.name === 'idle_check')!
  assert.equal(idle.started, false)
})

test('workspace tree/*.json + SKILL.md CDL + decision-trace.jsonl load and evaluate deterministically via 0-Token Dry-Run', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-the-harness-tree-'))
  t.after(() => { rmSync(cwd, { recursive: true, force: true }) })

  mkdirSync(join(cwd, 'tree', 'candidates'), { recursive: true })
  mkdirSync(join(cwd, 'skills', 'lint_fix'), { recursive: true })
  writeFileSync(
    join(cwd, 'skills', 'lint_fix', 'SKILL.md'),
    '# Lint Fix\nachieves: clean markdown links\ncheck: node tools/check-md-links.mts\n',
  )
  writeFileSync(
    join(cwd, 'tree', 'main.json'),
    JSON.stringify({
      id: 'root',
      name: 'workspace_root',
      kind: 'selector',
      evidence: 'validated',
      children: [
        {
          id: 'auto-lint',
          name: 'auto_lint',
          kind: 'leaf',
          when: { event: 'file_saved', facts: { dirty: true } },
          action: { kind: 'skill', skill: 'lint_fix' },
          evidence: 'validated',
        },
        {
          id: 'ci-fail-wake',
          name: 'ci_fail_wake',
          kind: 'leaf',
          when: { event: 'ci_failed', facts: { retries: 3 } },
          action: { kind: 'wake', message: 'Investigate persistent CI failure' },
          evidence: 'replayed',
        },
      ],
    }),
  )
  writeFileSync(
    join(cwd, 'tree', 'candidates', 'new_guard.json'),
    JSON.stringify({
      name: 'new_guard',
      kind: 'leaf',
      when: { event: 'disk_low' },
      action: { kind: 'remind', message: 'Clean cache' },
      replayPrecision: 0.92,
    }),
  )
  writeFileSync(
    join(cwd, 'decision-trace.jsonl'),
    [
      JSON.stringify({ action: 'nothing' }),
      JSON.stringify({ action: 'skill' }),
      JSON.stringify({ action: 'wake' }),
    ].join('\n') + '\n',
  )

  const bundle = buildTreeBundle({ cwd })
  assert.equal(bundle.sourceLabel, 'workspace-tree')
  assert.equal(bundle.absorbedZeroToken, 2)
  assert.equal(bundle.modelWakes, 1)
  assert.equal(bundle.workspaceCandidates.length, 1)
  assert.equal(bundle.workspaceCandidates[0]?.replayPrecision, 0.92)

  // Verify CDL metadata linked from SKILL.md.
  const lintNode = bundle.nodes[0]?.children[0]
  assert.equal(lintNode?.cdl?.achieves, 'clean markdown links')
  assert.equal(lintNode?.cdl?.check, 'node tools/check-md-links.mts')

  // Dry-run 1: 0-Token local skill absorption.
  const localDry = runDryRunEvaluation(bundle, { event: 'file_saved', facts: { dirty: true } })
  assert.equal(localDry.ok, true)
  assert.equal(localDry.wouldWakeModel, false)
  assert.equal(localDry.action.kind, 'skill')
  assert.deepEqual(localDry.matchedPath, ['workspace_root', 'workspace_root/auto_lint'])

  // Dry-run 2: Wake escalation.
  const wakeDry = runDryRunEvaluation(bundle, { event: 'ci_failed', facts: { retries: 3 } })
  assert.equal(wakeDry.wouldWakeModel, true)
  assert.equal(wakeDry.action.kind, 'wake')
  assert.deepEqual(wakeDry.matchedPath, ['workspace_root', 'workspace_root/ci_fail_wake'])

  // Dry-run 3: Tree miss -> nothing, no model wake.
  const missDry = runDryRunEvaluation(bundle, { event: 'unrelated', facts: {} })
  assert.equal(missDry.wouldWakeModel, false)
  assert.equal(missDry.action.kind, 'nothing')
  assert.deepEqual(missDry.matchedPath, [])

  // Human governance: reject path traversal, allow valid promote.
  assert.throws(() => applyWorkspaceCandidateAction(cwd, '../evil', 'promote'), /invalid candidateId/i)
  const promoted = applyWorkspaceCandidateAction(cwd, 'new_guard', 'promote')
  assert.equal(promoted.ok, true)
  assert.equal(existsSync(join(cwd, 'tree', 'new_guard.json')), true)
  assert.equal(existsSync(join(cwd, 'tree', 'candidates', 'new_guard.json')), false)
})
