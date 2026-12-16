import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { saveConfig } from '../src/config.mjs'
import { crossReview, runWithFailover } from '../src/router.mjs'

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
