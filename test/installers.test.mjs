import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { installTargets, SUPPORTED_TARGETS, upsertCodexToml } from '../src/installers.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(HERE, '..')

test('upsertCodexToml appends and updates cleanly without duplicating sections', () => {
  const first = upsertCodexToml('model = "o3"\n', '/path/to/mcp-server.mjs')
  assert.ok(first.includes('[mcp_servers.anvil_router]'))
  const second = upsertCodexToml(first, '/new/path/mcp-server.mjs')
  assert.equal((second.match(/\[mcp_servers\.anvil_router\]/g) || []).length, 1)
  assert.ok(second.includes('/new/path/mcp-server.mjs'))
})

test('installTargets dry-run writes nothing, --apply writes all 5 IDE configs cleanly', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'anvil-router-home-'))
  try {
    const dry = installTargets(['all'], { projectRoot: PROJECT_ROOT, home: fakeHome, dryRun: true })
    assert.equal(dry.length, SUPPORTED_TARGETS.length)
    assert.equal(existsSync(join(fakeHome, '.cursor', 'mcp.json')), false)

    const applied = installTargets(['all'], { projectRoot: PROJECT_ROOT, home: fakeHome, dryRun: false })
    assert.equal(applied.every((r) => r.applied), true)

    assert.equal(existsSync(join(fakeHome, '.gemini', 'config', 'plugins', 'anvil-router', 'plugin.json')), true)
    assert.ok(JSON.parse(readFileSync(join(fakeHome, '.cursor', 'mcp.json'), 'utf8')).mcpServers['anvil-router'])
    assert.ok(JSON.parse(readFileSync(join(fakeHome, '.claude.json'), 'utf8')).mcpServers['anvil-router'])
    assert.ok(JSON.parse(readFileSync(join(fakeHome, '.kiro', 'settings', 'mcp.json'), 'utf8')).mcpServers['anvil-router'])
    assert.ok(readFileSync(join(fakeHome, '.codex', 'config.toml'), 'utf8').includes('[mcp_servers.anvil_router]'))
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})
