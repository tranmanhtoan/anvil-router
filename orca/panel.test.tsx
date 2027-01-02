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
      statusLabel: 'Ready',
      statusTone: 'success' as const,
      resting: false,
      fixHint: '',
      fixAction: null,
      successes: 5,
      failures: 0,
      lastFailureClass: null,
      calls: 5,
      okCalls: 5,
      todayCalls: 2,
      todayTokens: 3200,
      todayCostUsd: 0.01,
    },
    {
      id: 'claude',
      vendor: 'anthropic',
      kind: 'cli',
      enabled: true,
      available: true,
      availabilityReason: 'ready',
      healthState: 'down',
      statusLabel: 'Resting · 40m',
      statusTone: 'warning' as const,
      resting: true,
      fixHint: 'Temporarily cooling down after rate limit. Anvil auto-routes to the next ready backend.',
      fixAction: 'reset_health',
      successes: 3,
      failures: 1,
      lastFailureClass: 'rate_limited',
      calls: 3,
      okCalls: 3,
      todayCalls: 1,
      todayTokens: 1200,
      todayCostUsd: 0.02,
    },
    {
      id: 'local',
      vendor: 'local',
      kind: 'local',
      enabled: false,
      available: false,
      availabilityReason: 'offline',
      healthState: 'healthy',
      statusLabel: 'Not set up',
      statusTone: 'neutral' as const,
      resting: false,
      fixHint: 'Start LM Studio (:1234) or Ollama (:11434)',
      fixAction: null,
      successes: 1,
      failures: 0,
      lastFailureClass: null,
      calls: 1,
      okCalls: 1,
      todayCalls: 0,
      todayTokens: 0,
      todayCostUsd: 0,
    },
  ],
  quota: {
    fetchedAt: Date.now(),
    antigravity: {
      available: true,
      source: 'daemon',
      gemini: {
        name: 'Gemini Models',
        weekly: { remaining: 36, resetsIn: '3d' },
        h5: { remaining: 99, resetsIn: '4h' },
      },
      thirdParty: null,
      pools: [{ label: 'Gemini 7d', remaining: 36, resetsIn: '3d' }],
    },
    codex: {
      available: true,
      plan: 'plus',
      primary: { remaining: 86, resetsIn: '2h' },
      secondary: { remaining: 92, resetsIn: '5d' },
    },
    local: { ok: false },
    balances: {},
  },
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
    today: {
      calls: 3,
      okCalls: 3,
      cacheHits: 1,
      crossReviews: 1,
      dlpRedactions: 1,
      inputTokens: 3800,
      outputTokens: 600,
      estimatedCostUsd: 0.03,
      estimatedSavedCalls: 1,
    },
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
      'anvil.inventory': {
        installedExtensions: [
          { uid: 'demo', id: 'demo', name: 'Demo skill', kind: 'skill', ide: 'codex', enabled: true },
          { uid: 'test', id: 'test', name: 'Sample MCP', kind: 'mcp', ide: 'cursor', enabled: false },
        ],
        plugins: [{ id: 'catalog', name: 'Catalog entry', kind: 'backend', enabled: false }],
        ideStatus: [{target:'cursor',installed:false},{target:'codex',installed:true}],
      },
      'anvil.control': input => { updatedSetting = input; return SAMPLE_SNAPSHOT },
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
  assert.ok(mounted.find({ text: /1 \/ 3/ }))
  assert.ok(mounted.find({ text: /36% left/ }))
  assert.ok(mounted.find({ text: /86% left/ }))
  assert.ok(mounted.find({ label: /claude: Resting · 40m/ }))
  assert.ok(mounted.find({ label: /Live Quota & Savings/ }))

  // Toggle Priority Mode
  await mounted.toggle({ label: /Priority Mode/ })
  assert.deepEqual(updatedSetting, { key: 'priorityMode', value: true })

  // Switch to Backends tab
  await mounted.select({ label: 'Anvil Router sections' }, 'backends')
  assert.ok(mounted.find({ label: 'Backend Routing Order' }))

  await mounted.select({ label: 'Anvil Router sections' }, 'extensions')
  assert.ok(mounted.find({ label: 'Demo skill' }))
  await mounted.select({ label: 'Type' }, 'skill')
  assert.ok(!mounted.find({ label: 'Sample MCP' }))
  await mounted.toggle({ label: 'Demo skill' })
  assert.equal((updatedSetting as {id:string}).id, 'demo')
  await mounted.select({ label: 'Extensions' }, 'catalog')
  assert.ok(mounted.find({label:'Catalog entry'}))
  await mounted.select({ label: 'Extensions' }, 'ides')
  assert.ok(mounted.find({text:'Install'}))
  await mounted.select({ label: 'Extensions' }, 'add')
  assert.ok(mounted.find({label:'Display name'}))
  assert.equal(mounted.errors.length, 0)

  // Switch to Cross-Review tab and trigger review
  await mounted.select({ label: 'Anvil Router sections' }, 'review')
  await mounted.press({ text: /Run Cross-Model Review/ })
  assert.ok(mounted.find({ label: /Review by claude/ }))

  // Switch to Security tab
  await mounted.select({ label: 'Anvil Router sections' }, 'security')
  assert.ok(mounted.find({ label: 'Anvil Router Ledger' }))

  await mounted.unmount()
})
