import assert from 'node:assert/strict'
import test from 'node:test'
import { computeBackendAvailability, formatStatusLine, parseAntigravityUsageJson, reconcileDetectedBackends } from '../src/quota.mjs'
import { DEFAULT_CONFIG } from '../src/config.mjs'

test('formatStatusLine renders Codex remaining %, Antigravity %, Local LLM, DLP, and RO/WR cleanly', () => {
  const line = formatStatusLine({
    config: { enabled: true, dlpMode: 'redact', writeMode: false },
    quota: {
      codex: {
        available: true,
        primary: { remaining: 82, resetsIn: '2h 14m' },
        secondary: { remaining: 91, resetsIn: '4d' },
      },
      antigravity: {
        available: true,
        pools: [{ label: 'Gemini 5h', remaining: 93, resetsIn: '4h' }],
      },
      local: { available: true, model: 'qwen3-4b' },
    },
    health: { codex: { state: 'healthy' } },
  })

  assert.ok(line.includes('● Anvil'))
  assert.ok(line.includes('Codex 5h 82% (2h 14m) · 7d 91%'))
  assert.ok(line.includes('Gemini 5h 93%'))
  assert.ok(line.includes('Local qwen3-4b'))
  assert.ok(line.includes('DLP:redact'))
  assert.ok(line.endsWith('RO'))
})

test('parseAntigravityUsageJson extracts Gemini and 3P 5h/weekly remaining percentages', () => {
  const parsed = parseAntigravityUsageJson({
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.876, reset_time: '2026-12-21T11:05:59Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.931, reset_time: '2026-12-16T13:47:58Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 1 },
              { id: '3p-5h', window: '5h', remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  })

  assert.equal(parsed.available, true)
  assert.equal(parsed.gemini.h5.remaining, 93)
  assert.equal(parsed.gemini.weekly.remaining, 88)
  assert.equal(parsed.thirdParty.h5.remaining, 100)
  assert.equal(parsed.thirdParty.weekly.remaining, 100)
})

test('formatStatusLine shows OpenCode ready when local HTTP server is offline', () => {
  const line = formatStatusLine({
    config: { enabled: true, dlpMode: 'redact', writeMode: false },
    quota: {
      codex: { available: false },
      opencode: { available: true, path: '/opt/homebrew/bin/opencode' },
      local: { available: false },
    },
    health: { codex: { state: 'healthy' } },
  })
  assert.ok(line.includes('OpenCode ready'))
})

test('computeBackendAvailability + reconcileDetectedBackends auto-enables available subs/opencode on top and respects manual toggles', () => {
  const cfg = structuredClone(DEFAULT_CONFIG)
  // Simulate upgraded config missing opencode in routingOrder
  cfg.routingOrder = ['codex', 'claude', 'openai', 'anthropic', 'local']

  const quota = {
    fetchedAt: Date.now(),
    codex: { available: true, primary: { remaining: 90 } },
    codexCli: { available: true, path: '/opt/homebrew/bin/codex' },
    claude: { available: false, path: '' },
    opencode: { available: true, path: '/opt/homebrew/bin/opencode' },
    local: { available: false, model: '' },
  }

  const avail = computeBackendAvailability({
    config: cfg,
    quota,
    resolveSecretFn: () => '',
  })

  assert.equal(avail.codex.available, true)
  assert.equal(avail.opencode.available, true)
  assert.equal(avail.claude.available, false)
  assert.equal(avail.openai.available, false)
  assert.equal(avail.local.available, false)

  const synced = reconcileDetectedBackends(cfg, avail)
  assert.equal(synced.changed, true)
  assert.equal(synced.nextBuiltInBackends.codex.enabled, true)
  assert.equal(synced.nextBuiltInBackends.opencode.enabled, true)
  assert.equal(synced.nextBuiltInBackends.claude.enabled, false)
  assert.equal(synced.nextBuiltInBackends.local.enabled, false)
  // Available & enabled backends float to the top: codex (sub) then opencode (free/local)
  assert.deepEqual(synced.nextRoutingOrder.slice(0, 2), ['codex', 'opencode'])

  // If user manually turns opencode OFF, auto-sync must NOT re-enable it
  const manualCfg = structuredClone(cfg)
  manualCfg.backends.opencode.enabled = false
  manualCfg.manualBackends = { opencode: false }
  const syncedManual = reconcileDetectedBackends(manualCfg, avail)
  assert.equal(syncedManual.nextBuiltInBackends.opencode.enabled, false)
  assert.equal(syncedManual.nextRoutingOrder[0], 'codex')
  assert.equal(syncedManual.nextRoutingOrder[1], 'opencode') // available-but-disabled sits above unavailable
})
