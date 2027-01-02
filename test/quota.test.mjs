import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  computeBackendAvailability,
  createQuotaAlertEvaluator,
  describeBackendState,
  fetchApiBalances,
  formatStatusLine,
  parseAntigravityHubJson,
  parseAntigravityUsageJson,
  queryAntigravityHub,
  reconcileDetectedBackends,
} from '../src/quota.mjs'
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

test('parseAntigravityHubJson and queryAntigravityHub read local daemon hub safely', async () => {
  const now = Date.parse('2026-12-16T10:00:00Z')
  const parsed = parseAntigravityHubJson({
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { window: 'weekly', remainingFraction: 0.36, resetTime: '2026-12-21T10:00:00Z' },
            { window: '5h', remainingFraction: 0.99, resetTime: '2026-12-16T14:00:00Z' },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { window: 'weekly', remainingFraction: 0.97 },
            { window: '5h', remainingFraction: 1 },
          ],
        },
      ],
    },
  }, now)
  assert.equal(parsed.available, true)
  assert.equal(parsed.source, 'daemon')
  assert.equal(parsed.gemini.weekly.remaining, 36)
  assert.equal(parsed.gemini.h5.remaining, 99)
  assert.equal(parsed.thirdParty.weekly.remaining, 97)

  const dir = mkdtempSync(join(tmpdir(), 'anvil-ag-hub-'))
  try {
    writeFileSync(
      join(dir, 'hub_live.json'),
      JSON.stringify({ pid: process.pid, httpPort: 43210, csrfToken: 'tok-123' }),
      'utf8',
    )
    const decoy = join(dir, 'real_decoy.json')
    writeFileSync(decoy, JSON.stringify({ pid: process.pid, httpPort: 43211, csrfToken: 'bad' }), 'utf8')
    symlinkSync(decoy, join(dir, 'hub_symlink.json'))

    let calledUrl = ''
    let calledToken = ''
    const res = await queryAntigravityHub({
      daemonDir: dir,
      now,
      fetchImpl: async (url, opts) => {
        calledUrl = url
        calledToken = opts.headers['X-Codeium-Csrf-Token']
        return {
          ok: true,
          json: async () => ({
            response: {
              groups: [
                { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.42 }] },
              ],
            },
          }),
        }
      },
    })
    assert.equal(res.available, true)
    assert.equal(res.source, 'daemon')
    assert.equal(res.gemini.h5.remaining, 42)
    assert.ok(calledUrl.includes('127.0.0.1:43210'))
    assert.equal(calledToken, 'tok-123')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fetchApiBalances fetches OpenRouter and DeepSeek USD balances when configured', async () => {
  const balances = await fetchApiBalances(
    {
      openrouter: { baseUrl: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY' },
      deepseek: { baseUrl: 'https://api.deepseek.com/v1', apiKeyEnv: 'DEEPSEEK_API_KEY' },
    },
    {
      force: true,
      resolveSecretFn: (name) => (name === 'OPENROUTER_API_KEY' ? 'or-key' : 'ds-key'),
      fetchImpl: async (url) => {
        if (url.includes('openrouter.ai')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ data: { total_credits: 10, total_usage: 1.6 } }),
          }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: '4.25' }] }),
        }
      },
    },
  )

  assert.equal(balances.openrouter.ok, true)
  assert.equal(balances.openrouter.remaining, 8.4)
  assert.equal(balances.deepseek.ok, true)
  assert.equal(balances.deepseek.remaining, 4.25)
})

test('createQuotaAlertEvaluator fires at most once per reset cycle and on low balance', () => {
  const evaluator = createQuotaAlertEvaluator({ lowQuotaPercent: 20, lowBalanceUsd: 2 })
  const snap1 = {
    codex: { available: true, primary: { remaining: 15, resetsAt: 1700000000000 } },
    antigravity: { available: true, pools: [{ label: 'Gemini 7d', remaining: 18, resetsAt: 1700500000000 }] },
    balances: { openrouter: { ok: true, currency: 'USD', remaining: 1.5 } },
  }

  const first = evaluator.evaluate(snap1)
  assert.equal(first.length, 3)

  // Same cycle must NOT spam again
  const second = evaluator.evaluate(snap1)
  assert.equal(second.length, 0)

  // New reset cycle fires again for Codex only
  const third = evaluator.evaluate({
    ...snap1,
    codex: { available: true, primary: { remaining: 10, resetsAt: 1700099999000 } },
  })
  assert.equal(third.length, 1)
  assert.equal(third[0].pool, 'codex:5h')
})

test('describeBackendState renders amber Resting countdown for rate limits and friendly hints', () => {
  const now = 1_700_000_000_000
  const resting = describeBackendState(
    {
      id: 'claude',
      kind: 'cli',
      enabled: true,
      available: true,
      healthState: 'down',
      lastFailureClass: 'rate_limited',
      downUntil: now + 40 * 60 * 1000,
    },
    now,
  )
  assert.equal(resting.resting, true)
  assert.equal(resting.tone, 'warning')
  assert.equal(resting.statusLabel, 'Resting · 40m')

  const authErr = describeBackendState(
    {
      id: 'openai',
      kind: 'api',
      enabled: true,
      available: true,
      healthState: 'down',
      lastFailureClass: 'auth_required',
    },
    now,
  )
  assert.equal(authErr.tone, 'danger')
  assert.equal(authErr.statusLabel, 'Auth expired')

  const paidBal = describeBackendState(
    {
      id: 'openrouter',
      kind: 'openai-compatible',
      enabled: true,
      available: true,
      healthState: 'healthy',
      balance: { ok: true, currency: 'USD', remaining: 8.4 },
    },
    now,
  )
  assert.equal(paidBal.tone, 'success')
  assert.equal(paidBal.statusLabel, '$8.40')
})
