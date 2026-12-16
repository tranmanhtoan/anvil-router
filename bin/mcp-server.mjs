#!/usr/bin/env node
// Zero-dependency stdio MCP server (JSON-RPC 2.0) for Anvil Router.
// Works across Antigravity, Cursor, Claude Code, Codex CLI, and Kiro.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { getDataDir, loadConfig, saveConfig } from '../src/config.mjs'
import { HealthStore } from '../src/health.mjs'
import { getInstallStatus, installTargets, SUPPORTED_TARGETS } from '../src/installers.mjs'
import { fetchQuotaSnapshot, formatStatusLine } from '../src/quota.mjs'
import { crossReview, readLedgerSummary, runWithFailover } from '../src/router.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(HERE, '..')
const APP_URI = 'ui://anvil-router/panel.html'
const APP_HTML_PATH = join(HERE, '..', 'app', 'panel.html')

function readRecentSessions(dataDir) {
  try {
    const p = join(dataDir, 'recent-sessions.json')
    if (existsSync(p)) {
      const list = JSON.parse(readFileSync(p, 'utf8'))
      if (Array.isArray(list)) return list.slice(0, 12)
    }
  } catch {
    // ignore
  }
  return []
}

async function buildSnapshot(notice = '', { forceQuota = false } = {}) {
  const dataDir = getDataDir()
  const config = loadConfig(dataDir)
  const healthStore = new HealthStore(dataDir)
  const backendIds = Object.keys(config.backends || {})
  const health = healthStore.snapshot(backendIds)
  const quota = await fetchQuotaSnapshot(config.backends?.local || {}, { force: forceQuota })
  return {
    notice,
    statusLine: formatStatusLine({ config, quota, health }),
    config,
    health,
    quota,
    sessions: readRecentSessions(dataDir),
    ideStatus: getInstallStatus(),
    ledger: readLedgerSummary(dataDir),
  }
}

async function handleAppAction(args = {}) {
  const dataDir = getDataDir()
  const cfg = loadConfig(dataDir)
  const action = String(args.action || 'refresh')

  if (action === 'toggle_enabled') {
    const next = saveConfig({ enabled: !cfg.enabled }, dataDir)
    return buildSnapshot(`Router ${next.enabled ? 'enabled' : 'disabled'}.`)
  }
  if (action === 'toggle_write') {
    const next = saveConfig({ writeMode: !cfg.writeMode }, dataDir)
    return buildSnapshot(`Write mode ${next.writeMode ? 'ON' : 'OFF (read-only)'}.`)
  }
  if (action === 'set_dlp_mode') {
    const val = ['redact', 'local-only', 'block'].includes(args.value) ? args.value : 'redact'
    saveConfig({ dlpMode: val }, dataDir)
    return buildSnapshot(`DLP policy set to "${val}".`)
  }
  if (action === 'toggle_backend' && args.backend && cfg.backends?.[args.backend]) {
    const id = String(args.backend)
    const nextEnabled = !cfg.backends[id].enabled
    saveConfig({ backends: { [id]: { enabled: nextEnabled } } }, dataDir)
    return buildSnapshot(`${id} ${nextEnabled ? 'enabled' : 'disabled'}.`)
  }
  if (action === 'promote_backend' && args.backend && cfg.backends?.[args.backend]) {
    const id = String(args.backend)
    const currentOrder = Array.isArray(cfg.routingOrder) ? cfg.routingOrder : Object.keys(cfg.backends)
    const nextOrder = [id, ...currentOrder.filter((x) => x !== id)]
    saveConfig({ routingOrder: nextOrder, backends: { [id]: { enabled: true } } }, dataDir)
    return buildSnapshot(`${id} set as primary agent.`)
  }
  if (action === 'set_language') {
    const lang = args.value === 'en' ? 'en' : 'vi'
    saveConfig({ language: lang }, dataDir)
    return buildSnapshot(lang === 'vi' ? 'Đã chuyển sang Tiếng Việt.' : 'Switched to English.')
  }
  if (action === 'toggle_compact') {
    const next = saveConfig({ compactMode: !cfg.compactMode }, dataDir)
    return buildSnapshot(next.compactMode ? (cfg.language === 'vi' ? 'Chế độ thu gọn: BẬT' : 'Compact mode: ON') : (cfg.language === 'vi' ? 'Chế độ thu gọn: TẮT' : 'Compact mode: OFF'))
  }
  if (action === 'toggle_reserve') {
    const next = saveConfig({ reserveGuard: !cfg.reserveGuard }, dataDir)
    return buildSnapshot(next.reserveGuard ? `Auto-reserve ${next.reservePercent}% ON.` : 'Auto-reserve OFF.')
  }
  if (action === 'toggle_priority') {
    const next = saveConfig({ priorityMode: !cfg.priorityMode }, dataDir)
    return buildSnapshot(next.priorityMode ? 'Priority delegation ON.' : 'Priority delegation OFF.')
  }
  if (action === 'install_ide' && args.value && SUPPORTED_TARGETS.includes(args.value)) {
    try {
      installTargets([args.value], { projectRoot: PROJECT_ROOT, dryRun: false })
      return buildSnapshot(`Installed anvil-router into ${args.value}.`)
    } catch (err) {
      return buildSnapshot(`Install failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (action === 'reset_health') {
    new HealthStore(dataDir).reset(args.backend || null)
    return buildSnapshot('Backend health & cooldowns reset.')
  }
  return buildSnapshot('', { forceQuota: Boolean(args.forceQuota) })
}

const TOOLS = [
  {
    name: 'delegate_task',
    description:
      'Delegate a self-contained read/analysis/drafting task through Anvil Router with deterministic secret redaction (DLP), cross-vendor failover (Codex -> Claude -> API -> Local LLM), and workspace confinement. Read-only by default; has no parameter to enable writes.',
    inputSchema: {
      type: 'object',
      properties: {
        tier: {
          type: 'string',
          enum: ['easy', 'medium', 'hard'],
          description: 'Task difficulty tier: easy, medium, or hard.',
        },
        prompt: {
          type: 'string',
          description: 'Self-contained prompt (workers do not see conversation history). End with "Reply briefly."',
        },
        task: {
          type: 'string',
          description: 'Short label for ledger tracking.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory inside the current workspace.',
        },
        preferredBackend: {
          type: 'string',
          enum: ['codex', 'claude', 'openai', 'anthropic', 'local'],
          description: 'Optional preferred backend. Setting "local" enforces local-only execution (never leaks to cloud).',
        },
      },
      required: ['tier', 'prompt'],
    },
  },
  {
    name: 'cross_review',
    description:
      'Run a read-only Cross-Model Code Review on a git diff (auto-collected if omitted) using a DIFFERENT vendor than authorVendor, with deterministic secret redaction.',
    inputSchema: {
      type: 'object',
      properties: {
        authorVendor: {
          type: 'string',
          enum: ['google', 'openai', 'anthropic', 'local'],
          description: 'Vendor of the model that wrote the code (router selects a different vendor to review).',
        },
        cwd: {
          type: 'string',
          description: 'Repository directory for git diff.',
        },
        diff: {
          type: 'string',
          description: 'Optional unified diff to review. If omitted, runs `git diff HEAD`.',
        },
        gitRef: {
          type: 'string',
          description: 'Optional git ref to diff against (e.g. "main" or "HEAD~1").',
        },
        focus: {
          type: 'string',
          description: 'Optional review focus (e.g. "security and auth edge cases").',
        },
        tier: {
          type: 'string',
          enum: ['easy', 'medium', 'hard'],
          description: 'Difficulty tier for reviewer model (default: hard).',
        },
      },
      required: ['authorVendor'],
    },
  },
  {
    name: 'router_status',
    description: 'Inspect Anvil Router configuration, backend health/probation states, DLP policy, and ledger summary.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'open_anvil_router',
    title: 'Anvil Router',
    description: 'Open the Anvil Router control panel (Read/Write switch, DLP policy, backend health, ledger stats).',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Anvil Router' },
          { type: 'global', title: 'Anvil Router' },
        ],
      },
    },
  },
  {
    name: 'anvil_router_app_action',
    description: 'Internal UI action handler for the Anvil Router control panel.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        value: { type: 'string' },
        backend: { type: 'string' },
      },
      required: ['action'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
]

function formatDelegateResult(res) {
  if (!res.ok) {
    return {
      isError: true,
      content: [{ type: 'text', text: res.error || 'Delegation failed.' }],
    }
  }
  const metaParts = [
    `backend=${res.backend}`,
    `vendor=${res.vendor}`,
    res.model ? `model=${res.model}` : '',
    `mode=${res.writeMode ? 'write' : 'read-only'}`,
    `ms=${res.ms}`,
    res.dlp?.secretCount ? `dlp=${res.dlp.action}(${res.dlp.secretCount})` : '',
  ].filter(Boolean)

  return {
    content: [
      {
        type: 'text',
        text: `${res.output}\n\n[${metaParts.join(' | ')}]`,
      },
    ],
  }
}

export async function handleRpcRequest(req) {
  const { id, method, params } = req
  if (method === 'notifications/initialized' || id === undefined) return null

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2025-03-26',
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: 'anvil-router',
          version: '0.1.0',
        },
      },
    }
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} }
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
  }

  if (method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          {
            uri: APP_URI,
            name: 'Anvil Router Control Panel',
            mimeType: 'text/html;profile=mcp-app',
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      },
    }
  }

  if (method === 'resources/read') {
    if (params?.uri === APP_URI) {
      const html = readFileSync(APP_HTML_PATH, 'utf8')
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: APP_URI,
              mimeType: 'text/html;profile=mcp-app',
              text: html,
            },
          ],
        },
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource: ${params?.uri}` } }
  }

  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments || {}

    if (name === 'delegate_task') {
      const res = await runWithFailover({
        kind: 'delegate',
        tier: args.tier || 'medium',
        prompt: String(args.prompt || ''),
        task: String(args.task || ''),
        cwd: args.cwd,
        preferredBackend: args.preferredBackend,
        allowedWorkspaces: Array.isArray(args._workspaces) ? args._workspaces : [],
      })
      return { jsonrpc: '2.0', id, result: formatDelegateResult(res) }
    }

    if (name === 'cross_review') {
      const res = await crossReview({
        authorVendor: args.authorVendor || 'google',
        cwd: args.cwd,
        diff: args.diff,
        gitRef: args.gitRef,
        focus: args.focus,
        tier: args.tier || 'hard',
        allowedWorkspaces: Array.isArray(args._workspaces) ? args._workspaces : [],
      })
      return { jsonrpc: '2.0', id, result: formatDelegateResult(res) }
    }

    if (name === 'router_status') {
      const snap = await buildSnapshot()
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(snap, null, 2) }],
          structuredContent: snap,
        },
      }
    }

    if (name === 'open_anvil_router') {
      const snap = await buildSnapshot()
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: snap.statusLine || 'Opened Anvil Router control panel.' }],
          structuredContent: snap,
        },
      }
    }

    if (name === 'anvil_router_app_action') {
      const snap = await handleAppAction(args)
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: snap.notice || 'OK' }],
          structuredContent: snap,
        },
      }
    }

    return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } }
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
}

function startServer() {
  let pending = 0
  let stdinClosed = false
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let req
    try {
      req = JSON.parse(trimmed)
    } catch {
      return
    }
    pending += 1
    void handleRpcRequest(req)
      .then((res) => {
        if (res) process.stdout.write(JSON.stringify(res) + '\n')
      })
      .catch((err) => {
        if (req?.id !== undefined) {
          process.stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: req.id,
              error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
            }) + '\n',
          )
        }
      })
      .finally(() => {
        pending -= 1
        if (stdinClosed && pending === 0) process.exit(0)
      })
  })

  rl.on('close', () => {
    stdinClosed = true
    if (pending === 0) process.exit(0)
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer()
}
