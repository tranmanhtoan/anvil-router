import assert from 'node:assert/strict'
import test from 'node:test'
import { scanAndRedact } from '../src/dlp.mjs'

test('redacts common API keys, JWTs, DB URLs, private keys, and env secrets without leaking raw values', () => {
  const rawOpenAi = 'sk-proj-abc1234567890defghijklmno'
  const rawGh = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz'
  const rawAws = 'AKIAIOSFODNN7EXAMPLE'
  const rawJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
  const sample = [
    `OPENAI_API_KEY=${rawOpenAi}`,
    `repeat=${rawOpenAi}`,
    `GH=${rawGh}`,
    `AWS=${rawAws}`,
    `TOKEN=${rawJwt}`,
    'DATABASE_URL=postgres://admin:superSecretPass99@db.internal:5432/prod',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkeydata\n-----END RSA PRIVATE KEY-----',
  ].join('\n')

  const res = scanAndRedact(sample, 'redact')
  assert.equal(res.redacted, true)
  assert.equal(res.action, 'redact')
  assert.equal(res.blocked, false)
  assert.equal(res.forceLocal, false)
  assert.ok(res.secretCount >= 6)

  // Ensure no raw secret survives in redacted text
  for (const leak of [rawOpenAi, rawGh, rawAws, rawJwt, 'superSecretPass99', 'MIIEowIBAAKCAQEAtestkeydata']) {
    assert.equal(res.text.includes(leak), false, `Expected ${leak} to be redacted`)
  }

  // Ensure findings never contain raw secret values
  const findingsJson = JSON.stringify(res.findings)
  assert.equal(findingsJson.includes(rawOpenAi), false)
  assert.equal(findingsJson.includes(rawGh), false)

  // Identical secret gets same placeholder
  const matches = res.text.match(/\[REDACTED:OPENAI_KEY#1\]/g) || []
  assert.equal(matches.length, 2)
})

test('ignores obvious placeholder values in env assignments', () => {
  const sample = 'OPENAI_API_KEY=your_api_key_here\nDB_PASSWORD=changeme\nAPI_SECRET=${MY_SECRET}'
  const res = scanAndRedact(sample, 'redact')
  assert.equal(res.redacted, false)
  assert.equal(res.secretCount, 0)
  assert.equal(res.action, 'allow')
})

test('supports local-only and block DLP modes', () => {
  const sample = 'Authorization: Bearer mySuperSecretBearerToken9999'

  const localRes = scanAndRedact(sample, 'local-only')
  assert.equal(localRes.action, 'local-only')
  assert.equal(localRes.forceLocal, true)
  assert.equal(localRes.blocked, false)
  assert.equal(localRes.text.includes('mySuperSecretBearerToken9999'), false)

  const blockRes = scanAndRedact(sample, 'block')
  assert.equal(blockRes.action, 'block')
  assert.equal(blockRes.blocked, true)
})
