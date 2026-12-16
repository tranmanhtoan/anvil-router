import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { classifyFailure, FailureClass } from '../src/classify.mjs'
import { atomicWriteFileSync, getVersion, saveConfig } from '../src/config.mjs'
import { HealthStore } from '../src/health.mjs'

test('classifies failure messages faithfully to Anvil rules', () => {
  assert.equal(classifyFailure('Unsafe path rejected: outside workspace'), FailureClass.UserError)
  assert.equal(classifyFailure('EDQUOT: disk quota exceeded'), FailureClass.Transient)
  assert.equal(classifyFailure('insufficient_quota on account'), FailureClass.Quota)
  assert.equal(classifyFailure('HTTP 429: Too Many Requests'), FailureClass.RateLimited)
  assert.equal(classifyFailure('HTTP 401: invalid_api_key'), FailureClass.AuthRequired)
  assert.equal(classifyFailure('socket hang up ECONNRESET'), FailureClass.Transient)
})

test('health state machine: 3 transient -> down, 1 rate-limit -> immediate down, probation recovery', () => {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-router-health-'))
  try {
    const store = new HealthStore(dir)
    const t0 = 1_000_000

    // UserError records nothing
    store.recordFailure('codex', FailureClass.UserError, t0)
    assert.equal(store.getState('codex', t0).state, 'healthy')
    assert.equal(store.getState('codex', t0).failures, 0)

    // 3 transient failures -> down
    store.recordFailure('codex', FailureClass.Transient, t0)
    store.recordFailure('codex', FailureClass.Transient, t0 + 1000)
    assert.equal(store.getState('codex', t0 + 1000).state, 'healthy')
    store.recordFailure('codex', FailureClass.Transient, t0 + 2000)
    assert.equal(store.getState('codex', t0 + 2000).state, 'down')
    assert.equal(store.isAvailable('codex', t0 + 2000), false)

    // 1 rate-limit -> immediate down
    store.recordFailure('claude', FailureClass.RateLimited, t0)
    const downState = store.getState('claude', t0)
    assert.equal(downState.state, 'down')

    // After cooldown expires -> probation
    const afterCooldown = downState.downUntil + 1
    assert.equal(store.getState('claude', afterCooldown).state, 'probation')
    assert.equal(store.isAvailable('claude', afterCooldown), true)

    // Probation failure doubles backoff
    const doubled = store.recordFailure('claude', FailureClass.RateLimited, afterCooldown)
    assert.equal(doubled.state, 'down')
    assert.equal(doubled.backoffMs, downState.backoffMs * 2)

    // Probation success recovers to healthy
    store.recordSuccess('claude', doubled.downUntil + 1)
    assert.equal(store.getState('claude', doubled.downUntil + 1).state, 'healthy')

    // Atomic writes leave no .tmp. files behind
    const files = readdirSync(dir)
    assert.equal(files.some((f) => f.includes('.tmp.')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('atomicWriteFileSync and saveConfig write cleanly without leaving .tmp. files and getVersion works', () => {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-router-atomic-'))
  try {
    const target = join(dir, 'nested', 'state.json')
    atomicWriteFileSync(target, '{"ok":true}\n')
    assert.equal(readFileSync(target, 'utf8'), '{"ok":true}\n')
    assert.equal(readdirSync(join(dir, 'nested')).some((f) => f.includes('.tmp.')), false)

    const cfg = saveConfig({ dlpRehydrateCli: true }, dir)
    assert.equal(cfg.dlpRehydrateCli, true)
    assert.equal(cfg.autoRouting.enabled, true)
    assert.equal(cfg.cache.enabled, true)
    assert.equal(readdirSync(dir).some((f) => f.includes('.tmp.')), false)

    const v1 = getVersion()
    const v2 = getVersion()
    assert.equal(typeof v1, 'string')
    assert.ok(v1.length > 0)
    assert.equal(v1, v2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
