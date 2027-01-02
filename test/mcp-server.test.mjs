import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { getVersion, saveConfig } from '../src/config.mjs'
import { writeManifestCache } from '../src/mcp-proxy.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER_PATH = resolve(HERE, '..', 'bin', 'mcp-server.mjs')

function spawnServer(dataDir, extraArgs = []) {
  const child = spawn(process.execPath, [SERVER_PATH, ...extraArgs], {
    env: { ...process.env, ANVIL_ROUTER_DATA_DIR: dataDir, ANVIL_MCP_APP: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const rl = createInterface({ input: child.stdout })
  const responses = new Map()
  const waiters = new Map()

  rl.on('line', (line) => {
    const msg = JSON.parse(line)
    if (waiters.has(msg.id)) {
      waiters.get(msg.id)(msg)
      waiters.delete(msg.id)
    } else {
      responses.set(msg.id, msg)
    }
  })

  const rpc = (id, method, params = {}) =>
    new Promise((resolveMsg) => {
      if (responses.has(id)) {
        resolveMsg(responses.get(id))
        return
      }
      waiters.set(id, resolveMsg)
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })

  return { child, rpc }
}

test('MCP stdio server isolates MCP App tools/resources when --mcp-app is not enabled', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'anvil-router-mcp-std-'))
  const { child, rpc } = spawnServer(dataDir)

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'cursor' } })
    assert.equal(init.result.serverInfo.name, 'anvil-router')
    assert.equal(init.result.serverInfo.version, getVersion())

    const tools = await rpc(2, 'tools/list')
    const names = tools.result.tools.map((t) => t.name)
    assert.deepEqual(names, ['delegate_task', 'cross_review', 'sidekick_fanout', 'anvil_rewind', 'task_status', 'task_result', 'router_status'])

    const resList = await rpc(3, 'resources/list')
    assert.deepEqual(resList.result.resources, [])

    const resRead = await rpc(4, 'resources/read', { uri: 'ui://anvil-router/panel.html' })
    assert.equal(resRead.error.code, -32602)

    const blockedChange = await rpc(7, 'tools/call', { name: 'anvil_confirm_change', arguments: {} })
    assert.equal(blockedChange.error.code, -32601)
    const blockedAction = await rpc(5, 'tools/call', {
      name: 'anvil_router_app_action',
      arguments: { action: 'toggle_write' },
    })
    assert.equal(blockedAction.error.code, -32602)

    const blockedOpen = await rpc(6, 'tools/call', {
      name: 'open_anvil_router',
      arguments: {},
    })
    assert.equal(blockedOpen.error.code, -32601)
  } finally {
    child.stdin.end()
    child.kill()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('MCP stdio server exposes MCP App status and app-only approval requests when --mcp-app is enabled', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'anvil-router-mcp-app-'))
  const { child, rpc } = spawnServer(dataDir, ['--mcp-app'])

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-03-26' })
    assert.equal(init.result.serverInfo.name, 'anvil-router')
    assert.equal(init.result.serverInfo.version, getVersion())

    const tools = await rpc(2, 'tools/list')
    const names = tools.result.tools.map((t) => t.name)
    assert.deepEqual(names, ['delegate_task', 'cross_review', 'sidekick_fanout', 'anvil_rewind', 'task_status', 'task_result', 'router_status', 'open_anvil_router', 'anvil_confirm_change'])
    assert.deepEqual(tools.result.tools.at(-1)._meta.ui.visibility, ['app'])
    const invalid = await rpc(31, 'tools/call', { name: 'anvil_confirm_change', arguments: { action: 'toggle_write' } })
    assert.ok(invalid.error)
    const inventory = await rpc(32, 'tools/call', { name: 'open_anvil_router', arguments: { includeExtensions: true } })
    assert.equal(inventory.result.structuredContent.extensionsLoaded, true)
    assert.ok(Array.isArray(inventory.result.structuredContent.installedExtensions))

    const panel = await rpc(3, 'resources/read', { uri: 'ui://anvil-router/panel.html' })
    const html = panel.result.contents[0].text
    assert.ok(html.includes('Anvil Router'))
    assert.ok(html.includes('liveQuotaTitle'))
    assert.ok(html.includes('sec-unconf'))
    assert.ok(html.includes('kpi-grid'))
    assert.ok(html.includes('sec-ext'))
    assert.doesNotThrow(() => new Function(html.split('<script>')[1].split('</script>')[0]))

    const opened = await rpc(30, 'tools/call', { name: 'open_anvil_router', arguments: {} })
    assert.equal(opened.result.structuredContent.extensionsLoaded, false)
    assert.ok(opened.result.structuredContent?.backendStates)
    assert.ok(opened.result.structuredContent.backendStates.codex?.statusLabel)

    for (const action of ['set_dlp_mode', 'toggle_write', 'toggle_feature', 'set_sandbox_mode', 'install_ide']) {
      const result = await rpc(4, 'tools/call', { name: 'anvil_router_app_action', arguments: { action } })
      assert.equal(result.error.code, -32602)
    }
    for (const async of [true, false]) {
      const result = await rpc(5, 'tools/call', {
        name: 'delegate_task', arguments: { async, loop: { verifyCmd: 'npm test' } },
      })
      assert.match(result.error.message, /allowedVerifyCommands/)
    }
  } finally {
    child.stdin.end()
    child.kill()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('MCP stdio server supports async delegate_task with task_status/task_result and opt-in mcpProxy search_tools', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'anvil-router-mcp-v10-'))
  // Disable all backends so async task finishes immediately with deterministic failure (no real CLI/network calls)
  saveConfig(
    {
      reserveGuard: false,
      mcpProxy: { enabled: false, servers: {} },
      backends: {
        codex: { enabled: false },
        claude: { enabled: false },
        openai: { enabled: false },
        anthropic: { enabled: false },
        local: { enabled: false },
      },
    },
    dataDir,
  )
  writeManifestCache(
    {
      servers: {
        docs: {
          tools: [{ name: 'search_api_docs', description: 'Search official library docs', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }],
          updatedAt: new Date().toISOString(),
        },
      },
    },
    dataDir,
  )

  const { child, rpc } = spawnServer(dataDir)
  try {
    await rpc(1, 'initialize', { protocolVersion: '2025-03-26' })

    // 1. mcpProxy disabled -> search_tools is hidden and rejected
    const listOff = await rpc(2, 'tools/list')
    assert.equal(listOff.result.tools.some((t) => t.name === 'search_tools'), false)
    const callOff = await rpc(3, 'tools/call', { name: 'search_tools', arguments: { query: 'docs' } })
    assert.equal(callOff.error.code, -32601)

    // 2. Enable mcpProxy -> search_tools becomes visible and returns cached match without inputSchema
    saveConfig({ mcpProxy: { enabled: true } }, dataDir)
    const listOn = await rpc(4, 'tools/list')
    assert.equal(listOn.result.tools.some((t) => t.name === 'search_tools'), true)
    assert.equal(listOn.result.tools.some((t) => t.name === 'describe_tool'), true)
    assert.equal(listOn.result.tools.some((t) => t.name === 'call_tool'), true)
    const searchRes = await rpc(5, 'tools/call', { name: 'search_tools', arguments: { query: 'docs' } })
    assert.equal(searchRes.result.structuredContent.matches[0].name, 'search_api_docs')
    assert.equal(searchRes.result.structuredContent.matches[0].inputSchema, undefined)

    // 3. Async delegate_task returns taskId immediately, and task_status / task_result reflect completion
    const asyncStart = await rpc(6, 'tools/call', {
      name: 'delegate_task',
      arguments: { tier: 'easy', prompt: 'Quick async test', async: true },
    })
    const taskId = asyncStart.result.structuredContent.taskId
    assert.ok(taskId && taskId.startsWith('task_'))

    // Poll briefly until background task settles
    let statusRec = null
    for (let i = 0; i < 20; i++) {
      const st = await rpc(10 + i, 'tools/call', { name: 'task_status', arguments: { taskId } })
      statusRec = st.result.structuredContent
      if (statusRec.status !== 'running') break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(statusRec.status, 'failed')

    const resCall = await rpc(40, 'tools/call', { name: 'task_result', arguments: { taskId } })
    assert.equal(resCall.result.isError, true)
    assert.ok(resCall.result.content[0].text.includes('No enabled/healthy backends'))
  } finally {
    child.stdin.end()
    child.kill()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
