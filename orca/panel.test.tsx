import assert from 'node:assert/strict'
import test from 'node:test'
import { mockHost, mount } from 'orca/testing'
import * as panel from './panel'

const SAMPLE_SNAPSHOT = {
  version: '1.0.0',
  statusLine: 'Codex 80% · Claude OK · Local offline · DLP:redact · RO',
  config: {
    enabled: true,
    dlpMode: 'redact',
    priorityMode: false,
    writeMode: false,
    allowLocalToCloudFailover: false,
    reserveGuard: true,
    reservePercent: 20,
    sandbox: 'auto',
    features: {
      liveQuota: true,
      localProbe: false,
      gitSafety: true,
      repoPolicy: true,
    },
  },
  workspace: {
    id: 'ws-1',
    name: 'anvil-router',
    branch: 'main',
    path: '/tmp/anvil-router',
  },
  backends: [
    {
      id: 'codex',
      vendor: 'openai',
      kind: 'cli',
      enabled: true,
      available: true,
      availabilityReason: 'ready',
      healthState: 'healthy',
      successes: 5,
      failures: 0,
      lastFailureClass: null,
      calls: 5,
      okCalls: 5,
    },
    {
      id: 'claude',
      vendor: 'anthropic',
      kind: 'cli',
      enabled: true,
      available: true,
      availabilityReason: 'ready',
      healthState: 'healthy',
      successes: 3,
      failures: 0,
      lastFailureClass: null,
      calls: 3,
      okCalls: 3,
    },
    {
      id: 'local',
      vendor: 'local',
      kind: 'local',
      enabled: true,
      available: false,
      availabilityReason: 'offline',
      healthState: 'healthy',
      successes: 1,
      failures: 0,
      lastFailureClass: null,
      calls: 1,
      okCalls: 1,
    },
  ],
  quota: { fetchedAt: Date.now(), local: { ok: false } },
  ledger: {
    totalCalls: 9,
    okCalls: 9,
    dlpRedactions: 2,
    dlpBlocks: 0,
    crossReviews: 3,
    cacheHits: 1,
    totalInputTokens: 12000,
    totalOutputTokens: 2400,
    estimatedCostUsd: 0.04,
    estimatedSavedCalls: 2,
    recent: [
      {
        ts: '2026-12-30T10:00:00.000Z',
        kind: 'cross_review',
        task: 'Review auth diff',
        backend: 'claude',
        vendor: 'anthropic',
        ok: true,
        cached: false,
        secretCount: 1,
        dlpAction: 'redact',
        durationMs: 1420,
      },
    ],
  },
  checkpoints: [
    {
      id: 'cp-1234',
      cwd: '/tmp/anvil-router',
      ref: 'abc1234',
      kind: 'stash',
      task: 'refactor-auth',
      ts: '2026-12-30T09:50:00.000Z',
    },
  ],
  alerts: [],
  repoPolicy: { exists: false, denyPaths: [], localOnlyPaths: [], denyCommands: [] },
  repoHooks: { hasHooks: false, trusted: true, changed: false, files: [] },
}

test('Anvil Router panel renders Overview, switches tabs, and triggers Cross-Model Review', async () => {
  let updatedSetting: unknown = null
  const host = mockHost({
    requests: {
      'anvil.snapshot': SAMPLE_SNAPSHOT,
      'anvil.updateSetting': (input) => {
        updatedSetting = input
        return {
          ...SAMPLE_SNAPSHOT,
          config: { ...SAMPLE_SNAPSHOT.config, priorityMode: true },
        }
      },
      'anvil.crossReview': {
        ok: true,
        backend: 'claude',
        vendor: 'anthropic',
        output: '### Low\n- Looks clean.',
        error: '',
        durationMs: 920,
        secretCount: 0,
        consensus: false,
      },
    },
  })

  const mounted = await mount(panel, { host })
  assert.equal(mounted.errors.length, 0)
  assert.equal(mounted.refusals.length, 0)
  assert.ok(mounted.find({ text: /Anvil Router/ }))
  assert.ok(mounted.find({ text: /3 \/ 3/ }))

  // Toggle Priority Mode
  await mounted.toggle({ label: /Priority Mode/ })
  assert.deepEqual(updatedSetting, { key: 'priorityMode', value: true })

  // Switch to Backends tab
  await mounted.select({ label: 'Anvil Router sections' }, 'backends')
  assert.ok(mounted.find({ label: 'Backend Routing Order' }))

  // Switch to Cross-Review tab and trigger review
  await mounted.select({ label: 'Anvil Router sections' }, 'review')
  await mounted.press({ text: /Run Cross-Model Review/ })
  assert.ok(mounted.find({ label: /Review by claude/ }))

  // Switch to Security tab
  await mounted.select({ label: 'Anvil Router sections' }, 'security')
  assert.ok(mounted.find({ label: 'Anvil Router Ledger' }))

  await mounted.unmount()
})
