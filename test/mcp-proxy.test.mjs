import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { performance } from 'node:perf_hooks'
import { loadConfig, saveConfig } from '../src/config.mjs'
import {
  describeTool,
  getManifestCachePath,
  importIdeMcpServers,
  LazyMcpPool,
  searchTools,
} from '../src/mcp-proxy.mjs'

const MOCK_MCP_SERVER_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const TOOLS = [
  {
    name: 'read_docs',
    description: 'Read project documentation for routing, policies, and architecture',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'Documentation topic to read' },
      },
      required: ['topic'],
    },
  },
  {
    name: 'query_db',
    description: 'Run read-only SQL queries against the analytics database',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'SQL SELECT statement' },
      },
      required: ['sql'],
    },
  },
];
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    if (process.env.ANVIL_TEST_SLOW_INIT) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-mcp', version: '1.0.0' },
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: TOOLS },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params || {};
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: name, args }) }],
      },
    }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: 'Method not found' },
  }) + '\\n');
});
`.trim()

const MOCK_SERVER_CFG = {
  command: process.execPath,
  args: ['-e', MOCK_MCP_SERVER_SCRIPT],
}

test('LazyMcpPool lazy-spawns, caches manifest, searches without inputSchema, describes, and executes tools', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'anvil-router-mcp-proxy-'))
  const pool = new LazyMcpPool({ dataDir, idleTtlMs: 5000 })

  try {
    // 0 active processes before first call (true lazy spawn)
    assert.deepEqual(pool.getActiveServerIds(), [])

    // Refresh manifest -> spawns mock server and caches tools
    const refreshed = await pool.refreshServerManifest('mock', MOCK_SERVER_CFG)
    assert.equal(refreshed.serverId, 'mock')
    assert.equal(refreshed.tools.length, 2)
    assert.deepEqual(pool.getActiveServerIds(), ['mock'])

    // Verify manifest file exists and has expected structure
    const cachePath = getManifestCachePath(dataDir)
    assert.ok(existsSync(cachePath))
    const rawCache = JSON.parse(readFileSync(cachePath, 'utf8'))
    assert.ok(rawCache.updatedAt)
    assert.equal(rawCache.servers.mock.tools.length, 2)

    // Search 'docs' -> ranks read_docs #1 without inputSchema in <10ms
    const t0 = performance.now()
    const hits = searchTools('docs', { dataDir })
    const elapsedMs = performance.now() - t0
    assert.ok(elapsedMs < 10, `Expected searchTools to take <10ms, took ${elapsedMs.toFixed(2)}ms`)
    assert.ok(hits.length >= 1)
    assert.equal(hits[0].serverId, 'mock')
    assert.equal(hits[0].name, 'read_docs')
    assert.equal('inputSchema' in hits[0], false)
    assert.ok(hits[0].score > 0)

    // Empty query returns top tools without inputSchema
    const allHits = searchTools('', { limit: 5, dataDir })
    assert.equal(allHits.length, 2)
    assert.equal('inputSchema' in allHits[0], false)

    // describeTool returns full inputSchema
    const desc = describeTool('mock', 'read_docs', { dataDir })
    assert.equal(desc.serverId, 'mock')
    assert.equal(desc.name, 'read_docs')
    assert.equal(desc.inputSchema.type, 'object')
    assert.ok(desc.inputSchema.properties.topic)
    assert.equal(describeTool('mock', 'nonexistent', { dataDir }), null)

    // callTool executes end-to-end and returns tool result
    const res = await pool.callTool('mock', 'read_docs', { topic: 'routing' }, MOCK_SERVER_CFG)
    assert.ok(Array.isArray(res.content))
    const parsed = JSON.parse(res.content[0].text)
    assert.deepEqual(parsed, { ok: true, tool: 'read_docs', args: { topic: 'routing' } })

    // Disabled server in config is excluded from searchTools
    saveConfig({ mcpProxy: { servers: { mock: { ...MOCK_SERVER_CFG, enabled: false } } } }, dataDir)
    assert.deepEqual(searchTools('docs', { dataDir }), [])
  } finally {
    pool.dispose()
    assert.deepEqual(pool.getActiveServerIds(), [])
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('LazyMcpPool reaps idle child processes after idleTtlMs', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'anvil-router-mcp-reap-'))
  const pool = new LazyMcpPool({ dataDir, idleTtlMs: 150 })

  try {
    assert.deepEqual(pool.getActiveServerIds(), [])
    const res = await pool.callTool('mock', 'query_db', { sql: 'SELECT 1' }, { ...MOCK_SERVER_CFG, env: { ANVIL_TEST_SLOW_INIT: '1' } })
    assert.equal(JSON.parse(res.content[0].text).tool, 'query_db')
    assert.deepEqual(pool.getActiveServerIds(), ['mock'])

    // Wait past idleTtlMs for idle reaper to kill child
    await new Promise((resolve) => setTimeout(resolve, 260))
    assert.deepEqual(pool.getActiveServerIds(), [])
  } finally {
    pool.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('importIdeMcpServers imports non-protected stdio MCPs from ~/.cursor/mcp.json and skips anvil-router', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'anvil-router-mcp-import-data-'))
  const fakeHome = mkdtempSync(join(tmpdir(), 'anvil-router-mcp-import-home-'))

  try {
    const cursorDir = join(fakeHome, '.cursor')
    mkdirSync(cursorDir, { recursive: true })
    writeFileSync(
      join(cursorDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          'anvil-router': { command: 'node', args: ['/path/to/anvil-router/bin/mcp-server.mjs'] },
          'docs-server': { command: 'npx', args: ['-y', '@example/docs-mcp'], env: { LOG_LEVEL: 'warn' } },
          'remote-sse': { url: 'https://example.com/mcp/sse' },
        },
      }, null, 2) + '\n',
      'utf8'
    )

    const result = importIdeMcpServers('cursor', { dataDir, home: fakeHome })
    assert.deepEqual(result.imported, ['docs-server'])
    assert.ok(result.skipped.includes('anvil-router'))
    assert.ok(result.skipped.includes('remote-sse'))

    const cfg = loadConfig(dataDir)
    assert.equal(cfg.mcpProxy.servers['anvil-router'], undefined)
    assert.equal(cfg.mcpProxy.servers['remote-sse'], undefined)
    assert.deepEqual(cfg.mcpProxy.servers['docs-server'], {
      enabled: true,
      command: 'npx',
      args: ['-y', '@example/docs-mcp'],
      env: { LOG_LEVEL: 'warn' },
      sourceIde: 'cursor',
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(fakeHome, { recursive: true, force: true })
  }
})
