import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseRetryAfter } from '../src/backends.mjs'
import { loadConfig, saveConfig } from '../src/config.mjs'
import { HealthStore } from '../src/health.mjs'
import { classifyTask, crossReview, readLedgerSummary, runWithFailover, selectCandidates } from '../src/router.mjs'

test('cloud-first failover falls back to Local LLM when codex & claude hit 429/503', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-router-failover-'))
  try {
    const called = []
    const executor = async (backendId) => {
      called.push(backendId)
      if (backendId === 'codex') return { ok: false, code: 429, error: 'HTTP 429 rate limit exceeded' }
      if (backendId === 'claude') return { ok: false, code: 503, error: 'HTTP 503 service unavailable' }
      if (backendId === 'local') return { ok: true, code: 0, output: 'local answer', model: 'qwen3-4b' }
      return { ok: false, code: 1, error: 'unexpected' }
    }

    const res = await runWithFailover({
      tier: 'medium',
      prompt: 'Summarize this module.',
      cwd: process.cwd(),
      dataDir: dir,
      executor,
    })

    assert.equal(res.ok, true)
    assert.equal(res.backend, 'local')
    assert.deepEqual(called, ['codex', 'claude', 'local'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DLP local-only mode forces local execution and NEVER leaks to cloud on local failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-router-local-guard-'))
  try {
    saveConfig({ dlpMode: 'local-only', allowLocalToCloudFailover: false }, dir)
    const called = []
    const executor = async (backendId) => {
      called.push(backendId)
      return { ok: false, code: 1, error: 'Local LLM offline' }
    }

    const res = await runWithFailover({
      tier: 'medium',
      prompt: 'Check this key: sk-proj-abc1234567890defghijklmno',
      cwd: process.cwd(),
      dataDir: dir,
      executor,
    })

    assert.equal(res.ok, false)
    assert.deepEqual(called, ['local'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('crossReview selects a different vendor than authorVendor and always enforces read-only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-router-review-'))
  try {
    // Even if global writeMode is ON, crossReview MUST run read-only
    saveConfig({ writeMode: true }, dir)

    let seenWriteMode = null
    let seenBackend = null
    const executor = async (backendId, _cfg, opts) => {
      seenBackend = backendId
      seenWriteMode = opts.writeMode
      return { ok: true, code: 0, output: 'High: potential SQL injection at app.js:12', model: 'reviewer-1' }
    }

    // Author is OpenAI -> must skip codex (vendor=openai) and pick claude (vendor=anthropic)
    const res = await crossReview({
      authorVendor: 'openai',
      diff: '--- a/app.js\n+++ b/app.js\n@@ -1 +1 @@\n+db.query("SELECT * FROM u WHERE id=" + id)\n',
      cwd: process.cwd(),
      dataDir: dir,
      executor,
    })

    assert.equal(res.ok, true)
    assert.equal(seenBackend, 'claude')
    assert.equal(res.vendor, 'anthropic')
    assert.equal(seenWriteMode, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reserveGuard demotes low-quota cloud backend behind healthy cloud peers without hard-blocking', () => {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-router-reserve-'))
  try {
    saveConfig({ reserveGuard: true, reservePercent: 20 }, dir)
    const cfg = loadConfig(dir)
    const health = new HealthStore(dir)

    const candidates = selectCandidates(cfg, health, {
      quota: {
        codex: { available: true, primary: { remaining: 15 } },
        claude: { available: true, primary: { remaining: 80 } },
      },
      dataDir: dir,
    })

    assert.deepEqual(candidates, ['claude', 'codex', 'local'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sticky prefix affinity routes repeat prefix to last healthy backend within TTL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-router-affinity-'))
  try {
    let now = 1_700_000_000_000
    const called = []
    let failCodex = true

    const executor = async (backendId) => {
      called.push(backendId)
      if (backendId === 'codex' && failCodex) {
        return { ok: false, code: 503, error: 'HTTP 503 temporary outage' }
      }
      return { ok: true, code: 0, output: `ok from ${backendId}`, model: `${backendId}-m` }
    }

    const systemPrompt = 'System context: You are analyzing payment-service architecture in detail. '.repeat(9)
    // Call 1: codex fails transiently (1 failure doesn't mark down), claude succeeds and records affinity
    const r1 = await runWithFailover({
      tier: 'medium',
      systemPrompt,
      prompt: 'Question 1: explain ledger invariants',
      cwd: process.cwd(),
      writeModeOverride: true, // bypass response cache to test routing
      dataDir: dir,
      executor,
      nowFn: () => now,
    })
    assert.equal(r1.ok, true)
    assert.equal(r1.backend, 'claude')

    // Call 2: codex is healthy again, same >=512-char prefix within TTL -> sticky affinity picks claude first
    failCodex = false
    now += 10_000
    called.length = 0
    const r2 = await runWithFailover({
      tier: 'medium',
      systemPrompt,
      prompt: 'Question 2: explain idempotency keys',
      cwd: process.cwd(),
      writeModeOverride: true,
      dataDir: dir,
      executor,
      nowFn: () => now,
    })
    assert.equal(r2.ok, true)
    assert.equal(r2.backend, 'claude')
    assert.deepEqual(called, ['claude'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('read-only response cache returns cached result with 0 executor calls and records usage + cacheHits in ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-router-cache-'))
  try {
    let execCount = 0
    const executor = async () => {
      execCount += 1
      return {
        ok: true,
        code: 0,
        output: 'Cached analysis result',
        model: 'gpt-4o-mini',
        usage: { input: 1000, output: 200, cached: 100 },
      }
    }

    const r1 = await runWithFailover({
      tier: 'medium',
      prompt: 'Analyze auth.mjs for race conditions',
      cwd: process.cwd(),
      dataDir: dir,
      executor,
    })
    assert.equal(r1.ok, true)
    assert.equal(r1.cached, false)
    assert.equal(execCount, 1)

    const r2 = await runWithFailover({
      tier: 'medium',
      prompt: 'Analyze auth.mjs for race conditions',
      cwd: process.cwd(),
      dataDir: dir,
      executor,
    })
    assert.equal(r2.ok, true)
    assert.equal(r2.cached, true)
    assert.equal(r2.output, 'Cached analysis result')
    assert.equal(execCount, 1, 'executor must NOT be called on cache hit')

    const summary = readLedgerSummary(dir)
    assert.equal(summary.totalCalls, 2)
    assert.equal(summary.okCalls, 2)
    assert.equal(summary.cacheHits, 1)
    assert.equal(summary.totalInputTokens, 1000)
    assert.equal(summary.totalOutputTokens, 200)
    assert.ok(summary.estimatedCostUsd > 0)
    assert.equal(summary.estimatedSavedCalls, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Retry-After resetAt propagates into HealthStore downUntil', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-router-retryafter-'))
  try {
    const now = 1_700_000_000_000
    assert.equal(parseRetryAfter('45', now), now + 45_000)
    const futureDate = new Date(now + 120_000).toUTCString()
    assert.equal(parseRetryAfter(futureDate, now), now + 120_000)

    const resetAt = now + 45_000
    const executor = async (backendId) => {
      if (backendId === 'codex') {
        return { ok: false, code: 429, error: 'HTTP 429 rate limited', resetAt }
      }
      return { ok: true, code: 0, output: 'fallback ok', model: 'claude-m' }
    }

    const res = await runWithFailover({
      tier: 'medium',
      prompt: 'Debug the crash in worker.mjs',
      cwd: process.cwd(),
      dataDir: dir,
      executor,
      nowFn: () => now,
    })
    assert.equal(res.ok, true)
    assert.equal(res.backend, 'claude')
    assert.equal(classifyTask('Debug the crash in worker.mjs', 'medium', 'delegate'), 'debug')

    const health = new HealthStore(dir)
    const state = health.getState('codex', now)
    assert.equal(state.state, 'down')
    assert.equal(state.downUntil, resetAt)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
