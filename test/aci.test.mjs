import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { compactDiff, compactOutput, LocalResponseCache } from '../src/aci.mjs'

test('compactDiff deprioritizes lockfiles and keeps high-signal source hunks with omitted summary', () => {
  const lockDiff = [
    'diff --git a/package-lock.json b/package-lock.json',
    '--- a/package-lock.json',
    '+++ b/package-lock.json',
    '@@ -1,50 +1,50 @@',
    ...Array.from({ length: 80 }, (_, i) => `+  "dep-${i}": { "version": "1.0.${i}", "integrity": "sha512-abcdef0123456789" },`),
  ].join('\n')

  const srcDiff = [
    'diff --git a/src/auth.mjs b/src/auth.mjs',
    '--- a/src/auth.mjs',
    '+++ b/src/auth.mjs',
    '@@ -10,4 +10,5 @@',
    ' export function verifyToken(tok) {',
    '-  return tok === "admin"',
    '+  return timingSafeEqual(tok, expected)',
    ' }',
  ].join('\n')

  const combined = `${lockDiff}\n${srcDiff}`
  const compacted = compactDiff(combined, 900)

  assert.ok(compacted.length <= 900, `expected <= 900 chars, got ${compacted.length}`)
  assert.ok(compacted.includes('diff --git a/src/auth.mjs b/src/auth.mjs'), 'should keep source file header')
  assert.ok(compacted.includes('timingSafeEqual'), 'should keep source hunk content')
  assert.ok(compacted.includes('omitted 1 file(s): package-lock.json'), 'should summarize omitted lockfile')
})

test('compactOutput strips ANSI codes, collapses blank lines, and applies head+tail compaction', () => {
  const colored = '\x1b[31mERROR:\x1b[0m build failed\n\n\n\nline 2\x1b[32m ok\x1b[0m'
  const clean = compactOutput(colored, 500)
  assert.equal(clean, 'ERROR: build failed\n\nline 2 ok')

  const longText = 'HEAD_START_' + 'A'.repeat(400) + 'MIDDLE' + 'B'.repeat(400) + '_TAIL_END'
  const compacted = compactOutput(longText, 200)
  assert.ok(compacted.length <= 200, `expected <= 200 chars, got ${compacted.length}`)
  assert.ok(compacted.startsWith('HEAD_START_'), 'should preserve head')
  assert.ok(compacted.endsWith('_TAIL_END'), 'should preserve tail')
  assert.ok(compacted.includes('ACI compacted: omitted'), 'should include omission marker')
})

test('LocalResponseCache supports hit, TTL expiry, and maxEntries eviction', () => {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-aci-cache-'))
  try {
    const cache = new LocalResponseCache(dir, { ttlMs: 1000, maxEntries: 2 })
    const k1 = cache.makeKey({ kind: 'delegate', tier: 'medium', prompt: 'p1', gitHash: 'g1' })
    const k2 = cache.makeKey({ kind: 'delegate', tier: 'medium', prompt: 'p2', gitHash: 'g1' })
    const k3 = cache.makeKey({ kind: 'delegate', tier: 'medium', prompt: 'p3', gitHash: 'g1' })

    const t0 = 1_700_000_000_000
    cache.set(k1, { output: 'r1' }, t0)
    assert.deepEqual(cache.get(k1, t0 + 500), { output: 'r1' })

    // TTL expired
    assert.equal(cache.get(k1, t0 + 1001), null)

    // Eviction when exceeding maxEntries=2
    cache.set(k1, { output: 'r1' }, t0 + 2000)
    cache.set(k2, { output: 'r2' }, t0 + 2100)
    cache.set(k3, { output: 'r3' }, t0 + 2200)

    assert.equal(cache.get(k1, t0 + 2300), null, 'oldest entry k1 should be evicted')
    assert.deepEqual(cache.get(k2, t0 + 2300), { output: 'r2' })
    assert.deepEqual(cache.get(k3, t0 + 2300), { output: 'r3' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
