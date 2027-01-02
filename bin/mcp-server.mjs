#!/usr/bin/env node
// Zero-dependency stdio MCP server (JSON-RPC 2.0) for Anvil Router.
// Works across Antigravity, Cursor, Claude Code, Codex CLI, and Kiro.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { getDataDir, getVersion, loadConfig } from '../src/config.mjs'
import { scanAndRedact, scanInboundOutput } from '../src/dlp.mjs'
import { rewindCheckpoint } from '../src/git-safety.mjs'
import { HealthStore } from '../src/health.mjs'
import { inventory } from '../src/panel-controls.mjs'
import { requestControl } from '../src/panel-approval.mjs'
import { describeTool, LazyMcpPool, searchTools } from '../src/mcp-proxy.mjs'
import { getBackendPluginsMap } from '../src/plugins.mjs'
import { computeBackendAvailability, describeBackendState, fetchQuotaSnapshot, formatStatusLine, getInstantQuotaSnapshot } from '../src/quota.mjs'
import { crossReview, readLedgerSummary, runWithFailover, sidekickFanout } from '../src/router.mjs'
import { completeTask, createTask, failTask, getTask, listTasks } from '../src/tasks.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(HERE, '..')
const APP_URI = 'ui://anvil-router/panel.html'
const APP_HTML_PATH = join(HERE, '..', 'app', 'panel.html')

const MCP_APP_TOOL_NAMES = new Set(['open_anvil_router', 'anvil_confirm_change'])
const MCP_PROXY_TOOL_NAMES = new Set(['search_tools', 'describe_tool', 'call_tool'])
const explicitApp = process.argv.includes('--mcp-app') || process.env.ANVIL_MCP_APP === '1'
let isMcpAppEnabled = explicitApp
let _proxyPool = null

function getProxyPool(dataDir = getDataDir()) {
  if (!_proxyPool || _proxyPool.dataDir !== dataDir) {
    if (_proxyPool) _proxyPool.dispose()
    const cfg = loadConfig(dataDir)
    _proxyPool = new LazyMcpPool({ dataDir, idleTtlMs: cfg.mcpProxy?.idleTtlMs ?? 300000 })
  }
  return _proxyPool
}

export function disposeServerResources() {
  if (_proxyPool) {
    _proxyPool.dispose()
    _proxyPool = null
  }
}

function detectMcpAppFromInit(params) {
  if (!params || typeof params !== 'object') return false
  if (params.capabilities?.experimental?.['com.google.antigravity/ui']) return true
  if (params.capabilities?.ui) return true
  if (typeof params.clientInfo?.name === 'string' && /antigravity/i.test(params.clientInfo.name)) return true
  return false
}

async function getLiveQuotaIfNeeded(cfg, dataDir = getDataDir()) {
  if (!cfg?.reserveGuard) return null
  const { snapshot, stale } = getInstantQuotaSnapshot(dataDir)
  if (stale && cfg.features?.liveQuota !== false) {
    void fetchQuotaSnapshot(cfg.backends?.local || {}, {
      force: false,
      dataDir,
      probeLocal: Boolean(cfg.features?.localProbe),
    }).catch(() => {})
  }
  return snapshot?.fetchedAt ? snapshot : null
}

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

async function buildSnapshot(
  notice = '',
  { forceQuota = false, includeExtensions = false, instant = true } = {},
) {
  const dataDir = getDataDir()
  const config = loadConfig(dataDir)
  const features = config.features || {}
  const effectiveBackends = { ...getBackendPluginsMap(config), ...(config.backends || {}) }
  const healthStore = new HealthStore(dataDir)

  let quota
  let quotaStale = false
  if (forceQuota) {
    quota = await fetchQuotaSnapshot(config.backends?.local || {}, {
      force: true,
      dataDir,
      probeLocal: Boolean(features.localProbe || forceQuota),
      backends: effectiveBackends,
    })
  } else if (!instant && features.liveQuota !== false) {
    quota = await fetchQuotaSnapshot(config.backends?.local || {}, {
      force: false,
      dataDir,
      probeLocal: Boolean(features.localProbe),
      backends: effectiveBackends,
    })
  } else {
    const res = getInstantQuotaSnapshot(dataDir)
    quota = res.snapshot
    quotaStale = res.stale
    if (res.stale && features.liveQuota !== false) {
      void fetchQuotaSnapshot(config.backends?.local || {}, {
        force: false,
        dataDir,
        probeLocal: Boolean(features.localProbe),
        backends: effectiveBackends,
      }).catch(() => {})
    }
  }

  const availability = computeBackendAvailability({ config, quota, backends: effectiveBackends })
  const backendIds = Object.keys(effectiveBackends)
  const health = healthStore.snapshot(backendIds)
  const backendStates = {}
  for (const id of backendIds) {
    const bCfg = config.backends?.[id] || effectiveBackends[id] || {}
    const h = healthStore.getState(id)
    const avail = availability[id] || { available: false, reason: 'unknown' }
    backendStates[id] = describeBackendState({
      id,
      kind: bCfg.kind || 'cli',
      enabled: bCfg.enabled !== false,
      available: Boolean(avail.available),
      healthState: h.state || 'healthy',
      lastFailureClass: h.lastFailureClass || null,
      downUntil: Number(h.downUntil) || 0,
      balance: quota?.balances?.[id] || null,
      envName: avail.envName || bCfg.apiKeyEnv || '',
    })
  }

  const shouldLoadExt = includeExtensions || Boolean(features.ideDiscovery)
  return {
    notice,
    statusLine: formatStatusLine({ config, quota, health }),
    config: {
      ...Object.fromEntries(['enabled','writeMode','priorityMode','reserveGuard','reservePercent','dlpMode','sandbox',
        'language','routingOrder','features'].map(k => [k, config[k]])),
      autoRouting: { enabled: config.autoRouting?.enabled !== false },
      cache: { enabled: config.cache?.enabled !== false },
      mcpProxy: { enabled: Boolean(config.mcpProxy?.enabled) },
    },
    backends: Object.fromEntries(Object.entries(effectiveBackends).map(([id, { name, enabled, kind, vendor, apiKeyEnv }]) =>
      [id, { name, enabled, kind, vendor, apiKeyEnv }])),
    availability,
    backendStates,
    ...(shouldLoadExt ? inventory(dataDir) : { extensionsLoaded: false }),
    health,
    quota,
    quotaStale,
    sessions: readRecentSessions(dataDir),

    ledger: readLedgerSummary(dataDir),
  }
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
          description: 'Optional preferred backend or backend plugin ID (e.g. codex, claude, openai, anthropic, local, or custom plugin ID). Setting "local" enforces local-only execution.',
        },
        isolation: {
          type: 'string',
          enum: ['none', 'worktree'],
          description: 'Optional git worktree isolation when writeMode is enabled (returns unified diff without modifying main working tree).',
        },
        loop: {
          type: 'object',
          description: 'Optional stateless backpressure loop (requires writeMode and an exact match in allowedVerifyCommands): { verifyCmd: string, maxIter?: number }.',
          properties: {
            verifyCmd: { type: 'string' },
            maxIter: { type: 'number' },
          },
        },
        async: {
          type: 'boolean',
          description: 'Optional: run task asynchronously in the background and immediately return a taskId for polling with task_status/task_result.',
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
        mode: {
          type: 'string',
          enum: ['single', 'consensus'],
          description: 'Review mode: single (default) or consensus (2 non-author reviewers + lazy 3rd arbiter on Critical/High disagreement).',
        },
      },
      required: ['authorVendor'],
    },
  },
  {
    name: 'sidekick_fanout',
    description:
      'Run up to 4 parallel READ-ONLY sidekick queries (roles: explorer, oracle, reviewer) across diverse/local backends and return a merged brief.',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: 'Up to 4 read-only tasks: [{ role, prompt, tier?, preferredBackend? }].',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: ['explorer', 'oracle', 'reviewer'] },
              prompt: { type: 'string' },
              tier: { type: 'string', enum: ['easy', 'medium', 'hard'] },
              preferredBackend: { type: 'string' },
            },
            required: ['role', 'prompt'],
          },
        },
        cwd: {
          type: 'string',
          description: 'Working directory inside the current workspace.',
        },
      },
      required: ['tasks'],
    },
  },
  {
    name: 'anvil_rewind',
    description:
      'Rewind tracked working tree changes in a git repo to a shadow checkpoint created before delegated writes.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Repository directory to rewind.',
        },
        checkpointId: {
          type: 'string',
          description: 'Optional checkpoint ID (defaults to latest checkpoint for cwd).',
        },
      },
      required: ['cwd'],
    },
  },
  {
    name: 'task_status',
    description: 'Check status of an async background task (or list recent tasks when taskId is omitted).',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Optional taskId returned by delegate_task({ async: true }).' },
      },
    },
  },
  {
    name: 'task_result',
    description: 'Fetch the full output or error of a completed/failed async background task.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task ID returned by delegate_task({ async: true }).' },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'search_tools',
    description: 'Search cached MCP tool manifests across lazy-proxied servers (returns compact matches without inputSchema).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (keywords or tool name).' },
        limit: { type: 'number', description: 'Max results (default: 10).' },
        serverId: { type: 'string', description: 'Optional server ID filter.' },
      },
    },
  },
  {
    name: 'describe_tool',
    description: 'Get the full inputSchema and description for a single lazy-proxied MCP tool.',
    inputSchema: {
      type: 'object',
      properties: {
        serverId: { type: 'string' },
        name: { type: 'string' },
      },
      required: ['serverId', 'name'],
    },
  },
  {
    name: 'call_tool',
    description: 'Invoke a lazy-proxied MCP tool (spawns downstream server on demand, enforces DLP & inbound scanning).',
    inputSchema: {
      type: 'object',
      properties: {
        serverId: { type: 'string' },
        name: { type: 'string' },
        arguments: { type: 'object' },
      },
      required: ['serverId', 'name'],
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
    description: 'View Anvil Router status, backend health and optional IDE inventory.',
    inputSchema: {
      type: 'object',
      properties: {
        includeExtensions: { type: 'boolean' },
        forceQuota: {
          type: 'boolean',
          description: 'Optional: force a fresh live quota and balance probe.',
        },
      },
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
    name: 'anvil_confirm_change',
    description: 'Request native user confirmation for one Anvil Router panel change.',
    _meta: { ui: { visibility: ['app'] } },
    inputSchema: {
      type: 'object', required: ['action', 'id'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['setting','backend','promote','reset','extension','catalog','add','ide'] },
        id: { type: 'string' }, value: { type: ['string','boolean'] }, plugin: { type: 'object' },
      },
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
    res.cached ? 'cached=true' : '',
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
    if (detectMcpAppFromInit(params)) {
      isMcpAppEnabled = true
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2025-03-26',
        capabilities: {
          tools: {},
          ...(isMcpAppEnabled ? { resources: {} } : {}),
        },
        serverInfo: {
          name: 'anvil-router',
          version: getVersion(),
        },
      },
    }
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} }
  }

  if (method === 'tools/list') {
    const proxyEnabled = Boolean(loadConfig(getDataDir()).mcpProxy?.enabled)
    const tools = TOOLS.filter((t) => {
      if (!explicitApp && t.name === 'anvil_confirm_change') return false
      if (!isMcpAppEnabled && MCP_APP_TOOL_NAMES.has(t.name)) return false
      if (!proxyEnabled && MCP_PROXY_TOOL_NAMES.has(t.name)) return false
      return true
    })
    return { jsonrpc: '2.0', id, result: { tools } }
  }

  if (method === 'resources/list') {
    if (!isMcpAppEnabled) {
      return { jsonrpc: '2.0', id, result: { resources: [] } }
    }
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
    if (isMcpAppEnabled && params?.uri === APP_URI) {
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

    if (MCP_APP_TOOL_NAMES.has(name) && !isMcpAppEnabled) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Tool "${name}" requires MCP App mode (--mcp-app)` },
      }
    }

    if (name === 'delegate_task') {
      const dataDir = getDataDir()
      const cfg = loadConfig(dataDir)
      if (args.loop != null && (!Array.isArray(cfg.allowedVerifyCommands) ||
          typeof args.loop.verifyCmd !== 'string' || !cfg.allowedVerifyCommands.includes(args.loop.verifyCmd))) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'verifyCmd requires an exact match in allowedVerifyCommands' } }
      }
      if (args.async === true) {
        const taskRec = createTask(
          {
            kind: 'delegate',
            task: String(args.task || args.prompt || '').slice(0, 120),
            tier: args.tier || 'medium',
            cwd: args.cwd || '',
          },
          dataDir,
        )
        void (async () => {
          try {
            const quota = await getLiveQuotaIfNeeded(cfg)
            const res = await runWithFailover({
              kind: 'delegate',
              tier: args.tier || 'medium',
              prompt: String(args.prompt || ''),
              task: String(args.task || ''),
              cwd: args.cwd,
              preferredBackend: args.preferredBackend,
              isolation: args.isolation || 'none',
              loop: args.loop || null,
              allowedWorkspaces: Array.isArray(args._workspaces) ? args._workspaces : [],
              dataDir,
              quota,
            })
            if (res.ok) completeTask(taskRec.id, res, dataDir)
            else failTask(taskRec.id, res.error || 'Delegation failed', dataDir)
          } catch (err) {
            failTask(taskRec.id, err, dataDir)
          }
        })()
        const payload = { taskId: taskRec.id, status: 'running' }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            structuredContent: payload,
          },
        }
      }
      const quota = await getLiveQuotaIfNeeded(cfg)
      const res = await runWithFailover({
        kind: 'delegate',
        tier: args.tier || 'medium',
        prompt: String(args.prompt || ''),
        task: String(args.task || ''),
        cwd: args.cwd,
        preferredBackend: args.preferredBackend,
        isolation: args.isolation || 'none',
        loop: args.loop || null,
        allowedWorkspaces: Array.isArray(args._workspaces) ? args._workspaces : [],
        dataDir,
        quota,
      })
      return { jsonrpc: '2.0', id, result: formatDelegateResult(res) }
    }

    if (name === 'task_status') {
      const dataDir = getDataDir()
      const payload = args.taskId ? getTask(String(args.taskId), dataDir) : listTasks(dataDir)
      if (args.taskId && !payload) {
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `Task "${args.taskId}" not found.` }] } }
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          structuredContent: Array.isArray(payload) ? { tasks: payload } : payload,
        },
      }
    }

    if (name === 'task_result') {
      const dataDir = getDataDir()
      const rec = getTask(String(args.taskId || ''), dataDir)
      if (!rec) {
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `Task "${args.taskId}" not found.` }] } }
      }
      if (rec.status === 'running') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Task "${rec.id}" is still running.` }],
            structuredContent: rec,
          },
        }
      }
      if (rec.status === 'failed') {
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: rec.error || 'Task failed.' }], structuredContent: rec },
        }
      }
      return { jsonrpc: '2.0', id, result: { ...formatDelegateResult(rec.result || { ok: true, output: '' }), structuredContent: rec } }
    }

    if (MCP_PROXY_TOOL_NAMES.has(name)) {
      const dataDir = getDataDir()
      const cfg = loadConfig(dataDir)
      if (!cfg.mcpProxy?.enabled) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Tool "${name}" requires mcpProxy.enabled = true (run \`anvil-router proxy enable\`).` },
        }
      }
      if (name === 'search_tools') {
        const matches = searchTools(String(args.query || ''), {
          limit: args.limit,
          serverId: args.serverId ? String(args.serverId) : '',
          dataDir,
        })
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(matches, null, 2) }],
            structuredContent: { matches },
          },
        }
      }
      if (name === 'describe_tool') {
        const desc = describeTool(String(args.serverId || ''), String(args.name || ''), { dataDir })
        if (!desc) {
          return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `Tool "${args.serverId}/${args.name}" not found in manifest cache.` }] } }
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(desc, null, 2) }],
            structuredContent: desc,
          },
        }
      }
      if (name === 'call_tool') {
        const serverId = String(args.serverId || '')
        const toolName = String(args.name || '')
        const serverCfg = cfg.mcpProxy?.servers?.[serverId]
        if (!serverCfg || serverCfg.enabled === false) {
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: `MCP proxy server "${serverId}" is not configured or disabled.` }] },
          }
        }
        const rawArgsStr = JSON.stringify(args.arguments || {})
        const dlp = scanAndRedact(rawArgsStr, cfg.dlpMode)
        if (dlp.blocked) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: `Blocked by DLP firewall before calling ${serverId}/${toolName}: detected ${dlp.secretCount} secret(s).` }],
            },
          }
        }
        try {
          const pool = getProxyPool(dataDir)
          const rawRes = await pool.callTool(serverId, toolName, args.arguments || {}, serverCfg)
          if (Array.isArray(rawRes?.content)) {
            const sanitized = rawRes.content.map((item) => {
              if (item && item.type === 'text' && typeof item.text === 'string') {
                const inbound = scanInboundOutput(item.text)
                return { ...item, text: inbound.text }
              }
              return item
            })
            return { jsonrpc: '2.0', id, result: { ...rawRes, content: sanitized } }
          }
          return { jsonrpc: '2.0', id, result: rawRes || { content: [{ type: 'text', text: 'OK' }] } }
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id,
            result: { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] },
          }
        }
      }
    }

    if (name === 'cross_review') {
      const cfg = loadConfig(getDataDir())
      const quota = await getLiveQuotaIfNeeded(cfg)
      const res = await crossReview({
        authorVendor: args.authorVendor || 'google',
        cwd: args.cwd,
        diff: args.diff,
        gitRef: args.gitRef,
        focus: args.focus,
        tier: args.tier || 'hard',
        mode: args.mode || 'single',
        allowedWorkspaces: Array.isArray(args._workspaces) ? args._workspaces : [],
        quota,
      })
      return { jsonrpc: '2.0', id, result: formatDelegateResult(res) }
    }

    if (name === 'sidekick_fanout') {
      const cfg = loadConfig(getDataDir())
      const quota = await getLiveQuotaIfNeeded(cfg)
      const res = await sidekickFanout({
        tasks: args.tasks,
        cwd: args.cwd,
        allowedWorkspaces: Array.isArray(args._workspaces) ? args._workspaces : [],
        quota,
      })
      return {
        jsonrpc: '2.0',
        id,
        result: res.ok
          ? { content: [{ type: 'text', text: res.summary }], structuredContent: res }
          : { isError: true, content: [{ type: 'text', text: res.error || 'Sidekick fan-out failed.' }] },
      }
    }

    if (name === 'anvil_rewind') {
      const res = await rewindCheckpoint(args.cwd || process.cwd(), {
        checkpointId: args.checkpointId || '',
        dataDir: getDataDir(),
      })
      return {
        jsonrpc: '2.0',
        id,
        result: res.ok
          ? { content: [{ type: 'text', text: `Rewound to checkpoint ${res.id} (${res.kind}: ${res.ref.slice(0, 8)}).` }], structuredContent: res }
          : { isError: true, content: [{ type: 'text', text: res.error || 'Rewind failed.' }] },
      }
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

    if (name === 'anvil_confirm_change') {
      if (!explicitApp) return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Explicit MCP App mode required' } }
      await requestControl(args)
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Applied' }] } }
    }

    if (name === 'open_anvil_router') {
      const snap = await buildSnapshot('', { forceQuota: Boolean(args.forceQuota), includeExtensions: args.includeExtensions === true })
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: snap.statusLine || 'Opened Anvil Router control panel.' }],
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

  const cleanup = () => {
    disposeServerResources()
  }
  process.on('SIGINT', () => {
    cleanup()
    process.exit(0)
  })
  process.on('SIGTERM', () => {
    cleanup()
    process.exit(0)
  })

  rl.on('close', () => {
    stdinClosed = true
    if (pending === 0) {
      cleanup()
      process.exit(0)
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer()
}
