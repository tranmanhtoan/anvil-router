import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { getVersion } from '../src/config.mjs'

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
    assert.deepEqual(names, ['delegate_task', 'cross_review', 'sidekick_fanout', 'anvil_rewind', 'router_status'])

    const resList = await rpc(3, 'resources/list')
    assert.deepEqual(resList.result.resources, [])

    const resRead = await rpc(4, 'resources/read', { uri: 'ui://anvil-router/panel.html' })
    assert.equal(resRead.error.code, -32602)

    const blockedAction = await rpc(5, 'tools/call', {
      name: 'anvil_router_app_action',
      arguments: { action: 'toggle_write' },
    })
    assert.equal(blockedAction.error.code, -32601)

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

test('MCP stdio server exposes MCP App tools, resources, and actions when --mcp-app is enabled', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'anvil-router-mcp-app-'))
  const { child, rpc } = spawnServer(dataDir, ['--mcp-app'])

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-03-26' })
    assert.equal(init.result.serverInfo.name, 'anvil-router')
    assert.equal(init.result.serverInfo.version, getVersion())

    const tools = await rpc(2, 'tools/list')
    const names = tools.result.tools.map((t) => t.name)
    assert.deepEqual(names, ['delegate_task', 'cross_review', 'sidekick_fanout', 'anvil_rewind', 'router_status', 'open_anvil_router', 'anvil_router_app_action'])

    const panel = await rpc(3, 'resources/read', { uri: 'ui://anvil-router/panel.html' })
    assert.ok(panel.result.contents[0].text.includes('Anvil Router'))

    const toggled = await rpc(4, 'tools/call', {
      name: 'anvil_router_app_action',
      arguments: { action: 'set_dlp_mode', value: 'local-only' },
    })
    assert.equal(toggled.result.structuredContent.config.dlpMode, 'local-only')
  } finally {
    child.stdin.end()
    child.kill()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
