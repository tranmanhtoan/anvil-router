import assert from 'node:assert/strict'
import test from 'node:test'
import { formatStatusLine, parseAntigravityUsageJson } from '../src/quota.mjs'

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
