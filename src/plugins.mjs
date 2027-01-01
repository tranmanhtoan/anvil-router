import { homedir } from 'node:os'
import { getDataDir, loadConfig, writeConfig } from './config.mjs'
import { validateCloneUrl, validateSkillDirs, inspectPluginRuntime, validatePluginRuntimePaths, syncPluginToRuntime, uninstallPluginFromRuntime } from './plugin-runtime.mjs'

export const PLUGIN_KINDS = ['mcp', 'plugin', 'skill', 'backend']
export const BACKEND_TRANSPORTS = ['openai-compatible', 'anthropic-api', 'cli', 'local']
export const RESERVED_PLUGIN_IDS = new Set(['codex', 'claude', 'opencode', 'openai', 'anthropic', 'local'])

export const DEFAULT_PLUGINS = {
  context7: {
    id: 'context7',
    name: 'Context7',
    kind: 'mcp',
    enabled: false,
    description:
      'Context7 dùng MCP để lấy tài liệu chính thức mới nhất của thư viện và framework khi cần. AI có thể tra cách dùng API ngay lúc viết mã để tránh dùng cú pháp cũ.',
    repoUrl: 'https://github.com/upstash/context7',
    command: 'npx',
    args: ['-y', '@upstash/context7-mcp'],
    baseUrl: '',
    apiKeyEnv: '',
    vendor: '',
    transport: '',
    model: '',
    models: { easy: '', medium: '', hard: '' },
    instructions: '',
    builtInCatalog: true,
  },
  codegraph: {
    id: 'codegraph',
    name: 'CodeGraph',
    kind: 'mcp',
    enabled: false,
    description:
      'CodeGraph dùng cây cú pháp (AST) do Tree-sitter tạo để xây dựng đồ thị lời gọi ngay trên máy. AI có thể lần theo các ký hiệu trong mã, tìm hàm gọi chúng và đánh giá phạm vi ảnh hưởng của thay đổi trong kho mã lớn.',
    repoUrl: 'https://github.com/codegraphcontext/CodeGraphContext',
    command: 'npx',
    args: ['-y', 'codegraph-mcp'],
    baseUrl: '',
    apiKeyEnv: '',
    vendor: '',
    transport: '',
    model: '',
    models: { easy: '', medium: '', hard: '' },
    instructions: '',
    builtInCatalog: true,
  },
  superpowers: {
    id: 'superpowers',
    name: 'Superpowers',
    kind: 'plugin',
    enabled: false,
    description:
      'Superpowers nạp quy trình phát triển theo từng bước (Lập kế hoạch → TDD → Gỡ lỗi → Rà soát mã), giúp AI lên kế hoạch trước khi sửa và kiểm tra lại mã sau đó.',
    repoUrl: 'https://github.com/obra/superpowers',
    gitCloneUrl: 'https://github.com/obra/superpowers.git',
    command: '',
    args: [],
    baseUrl: '',
    apiKeyEnv: '',
    vendor: '',
    transport: '',
    model: '',
    models: { easy: '', medium: '', hard: '' },
    instructions:
      'Follow the structured Superpowers workflow: Plan -> TDD -> Systematic Debugging -> Code Review before finalizing changes.',
    builtInCatalog: true,
  },
  'frontend-design': {
    id: 'frontend-design',
    name: 'Frontend Design',
    kind: 'skill',
    enabled: false,
    description:
      'Anthropic Frontend Design nạp skill UI/UX chính thức giúp AI tạo bố cục có nét riêng, chọn kiểu chữ phù hợp và trau chuốt giao diện mà không cần thêm thư viện.',
    repoUrl: 'https://github.com/anthropics/skills',
    command: '',
    args: [],
    baseUrl: '',
    apiKeyEnv: '',
    vendor: '',
    transport: '',
    model: '',
    models: { easy: '', medium: '', hard: '' },
    instructions:
      'Apply high-craft frontend design principles: distinctive layout, deliberate typography, cohesive color tokens, and polished micro-interactions without unnecessary dependencies.',
    builtInCatalog: true,
  },
  ponytail: {
    id: 'ponytail',
    name: 'Ponytail',
    kind: 'skill',
    enabled: false,
    description:
      'Chế độ Senior dev tối giản (YAGNI): chọn thay đổi nhỏ nhất giải quyết trọn vẹn bài toán, chống over-engineering, kèm review/audit/debt tracker và trả lời ngắn gọn dễ hiểu.',
    repoUrl: 'https://github.com/DietrichGebert/ponytail',
    command: '',
    args: [],
    baseUrl: '',
    apiKeyEnv: '',
    vendor: '',
    transport: '',
    model: '',
    models: { easy: '', medium: '', hard: '' },
    instructions:
      'Lazy senior dev mode (YAGNI): make the smallest complete change that solves the task cleanly without bloat or unnecessary abstractions, and report skipped checks or risks concisely.',
    skillDirs: [
      'ponytail',
      'ponytail-audit',
      'ponytail-debt',
      'ponytail-gain',
      'ponytail-help',
      'ponytail-review',
      'ponytail-task-to-pr',
    ],
    builtInCatalog: true,
  },
  'sequential-thinking': {
    id: 'sequential-thinking',
    name: 'Sequential Thinking',
    kind: 'mcp',
    enabled: false,
    description:
      'Máy chủ MCP chính thức của Anthropic giúp AI phân rã bài toán phức tạp thành từng bước suy luận có kiểm chứng, giảm lỗi logic khi thiết kế kiến trúc hoặc gỡ lỗi khó.',
    repoUrl: 'https://github.com/modelcontextprotocol/servers',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    baseUrl: '',
    apiKeyEnv: '',
    vendor: '',
    transport: '',
    model: '',
    models: { easy: '', medium: '', hard: '' },
    instructions: '',
    builtInCatalog: true,
  },
  playwright: {
    id: 'playwright',
    name: 'Playwright MCP',
    kind: 'mcp',
    enabled: false,
    description:
      'Playwright MCP cho phép AI điều khiển trình duyệt thật (kiểm tra giao diện, bấm nút, điền biểu mẫu, chụp màn hình, kiểm thử E2E) qua cấu trúc Accessibility Tree nhanh và ổn định.',
    repoUrl: 'https://github.com/microsoft/playwright-mcp',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    baseUrl: '',
    apiKeyEnv: '',
    vendor: '',
    transport: '',
    model: '',
    models: { easy: '', medium: '', hard: '' },
    instructions: '',
    builtInCatalog: true,
  },
}

export function validatePluginId(rawId) {
  const id = String(rawId || '').trim().toLowerCase()
  if (!id) throw new Error('Plugin ID is required.')
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(id)) {
    throw new Error('Plugin ID must be 1-40 chars: lowercase letters, digits, "-" or "_", starting with a letter/digit.')
  }
  if (RESERVED_PLUGIN_IDS.has(id)) {
    throw new Error(`Plugin ID "${id}" is reserved for a built-in backend.`)
  }
  return id
}

function normalizeArgs(rawArgs) {
  if (Array.isArray(rawArgs)) {
    return rawArgs.map((s) => String(s).trim()).filter(Boolean)
  }
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (!trimmed) return []
    return trimmed.split(/\s+/).filter(Boolean)
  }
  return []
}

function normalizeUrl(rawUrl) {
  const s = String(rawUrl || '').trim()
  if (!s) return ''
  if (!/^https?:\/\//i.test(s)) {
    throw new Error(`Invalid URL "${s}": must start with http:// or https://`)
  }
  return s
}

export function normalizePluginInput(input = {}, existing = null) {
  const id = existing ? existing.id : validatePluginId(input.id)
  const kind = String(input.kind ?? existing?.kind ?? 'plugin').trim().toLowerCase()
  if (!PLUGIN_KINDS.includes(kind)) {
    throw new Error(`Invalid plugin kind "${kind}". Supported: ${PLUGIN_KINDS.join(', ')}`)
  }

  const name = String(input.name ?? existing?.name ?? id).trim()
  if (!name) throw new Error('Plugin name is required.')

  const description = String(input.description ?? existing?.description ?? '').trim()
  const repoUrl = normalizeUrl(input.repoUrl !== undefined ? input.repoUrl : existing?.repoUrl || '')
  const gitCloneUrl = validateCloneUrl(input.gitCloneUrl !== undefined ? input.gitCloneUrl : existing?.gitCloneUrl || '')
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : Boolean(existing?.enabled ?? true)
  const command = String(input.command !== undefined ? input.command : existing?.command || '').trim()
  const args = input.args !== undefined ? normalizeArgs(input.args) : normalizeArgs(existing?.args)
  const baseUrl = normalizeUrl(input.baseUrl !== undefined ? input.baseUrl : existing?.baseUrl || '')
  const apiKeyEnv = String(input.apiKeyEnv !== undefined ? input.apiKeyEnv : existing?.apiKeyEnv || '').trim()
  const model = String(input.model !== undefined ? input.model : existing?.model || '').trim()
  const instructions = String(input.instructions !== undefined ? input.instructions : existing?.instructions || '').trim()
  const vendor = String(input.vendor !== undefined ? input.vendor : existing?.vendor || (kind === 'backend' ? id : '')).trim()

  let transport = String(input.transport !== undefined ? input.transport : existing?.transport || '').trim().toLowerCase()
  if (kind === 'backend') {
    if (!transport) transport = command ? 'cli' : 'openai-compatible'
    if (!BACKEND_TRANSPORTS.includes(transport)) {
      throw new Error(`Invalid backend transport "${transport}". Supported: ${BACKEND_TRANSPORTS.join(', ')}`)
    }
    if (transport === 'cli' && !command) {
      throw new Error('Backend plugin with transport "cli" requires a command.')
    }
    if ((transport === 'openai-compatible' || transport === 'anthropic-api') && !baseUrl) {
      throw new Error(`Backend plugin with transport "${transport}" requires a baseUrl.`)
    }
  } else {
    transport = ''
  }

  const rawModels = input.models && typeof input.models === 'object' ? input.models : existing?.models || {}
  const models = {
    easy: String(rawModels.easy || '').trim(),
    medium: String(rawModels.medium || '').trim(),
    hard: String(rawModels.hard || '').trim(),
  }

  const now = new Date().toISOString()
  return {
    id,
    name,
    kind,
    enabled,
    description,
    repoUrl,
    gitCloneUrl,
    command,
    args,
    baseUrl,
    apiKeyEnv,
    vendor,
    transport,
    model,
    models,
    instructions,
    skillDirs: validateSkillDirs(input.skillDirs === undefined ? existing?.skillDirs ?? [] : input.skillDirs),
    builtInCatalog: Boolean(existing?.builtInCatalog),
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  }
}

export function getPluginsMap(cfg) {
  if (cfg && cfg.plugins && typeof cfg.plugins === 'object' && !Array.isArray(cfg.plugins)) {
    const removed = new Set(Array.isArray(cfg.removedCatalogIds) ? cfg.removedCatalogIds : [])
    const merged = structuredClone(cfg.plugins)
    for (const [id, item] of Object.entries(DEFAULT_PLUGINS)) {
      if (!merged[id] && !removed.has(id)) {
        merged[id] = structuredClone(item)
      }
    }
    return merged
  }
  return structuredClone(DEFAULT_PLUGINS)
}

function safeInspectPluginRuntime(plugin, home) {
  try {
    return inspectPluginRuntime(plugin, { home })
  } catch (err) {
    return {
      installed: false,
      active: false,
      path: '',
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

function pluginRuntimeFields(rt) {
  const fields = {
    installed: rt.installed,
    runtimeActive: rt.active,
    runtimePath: rt.path,
  }
  if (rt.error) fields.runtimeError = rt.error
  return fields
}

export function listPlugins(dataDir = getDataDir(), { home = homedir() } = {}) {
  const cfg = loadConfig(dataDir)
  const initialized = Boolean(cfg && cfg.plugins && typeof cfg.plugins === 'object' && !Array.isArray(cfg.plugins))
  const list = Object.values(getPluginsMap(cfg))
  return list.map((p) => {
    const rt = safeInspectPluginRuntime(p, home)
    const effectiveEnabled = !initialized && p.builtInCatalog && p.kind !== 'backend' ? rt.active : Boolean(p.enabled)
    return {
      ...p,
      enabled: effectiveEnabled,
      ...pluginRuntimeFields(rt),
    }
  })
}

export function getPlugin(id, dataDir = getDataDir(), { home = homedir() } = {}) {
  const key = String(id || '').trim().toLowerCase()
  return listPlugins(dataDir, { home }).find((p) => p.id === key) || null
}

function syncRoutingOrder(cfg, plugin, { remove = false } = {}) {
  const order = Array.isArray(cfg.routingOrder) ? [...cfg.routingOrder] : Object.keys(cfg.backends || {})
  const filtered = order.filter((x) => x !== plugin.id)
  if (remove || plugin.kind !== 'backend') {
    cfg.routingOrder = filtered
    return
  }
  // Insert cloud backend plugins before 'local'; local backend plugins at the end
  if (plugin.transport === 'local') {
    filtered.push(plugin.id)
  } else {
    const localIdx = filtered.indexOf('local')
    if (localIdx >= 0) filtered.splice(localIdx, 0, plugin.id)
    else filtered.push(plugin.id)
  }
  cfg.routingOrder = filtered
}

export function addPlugin(input, dataDir = getDataDir(), { syncRuntime = true, home = homedir(), allowNetworkClone = true } = {}) {
  const cfg = loadConfig(dataDir)
  const map = getPluginsMap(cfg)
  const plugin = normalizePluginInput(input, null)
  if (map[plugin.id]) {
    throw new Error(`Plugin "${plugin.id}" already exists. Use edit/update instead.`)
  }
  validatePluginRuntimePaths(plugin, { home })
  map[plugin.id] = plugin
  cfg.plugins = map
  syncRoutingOrder(cfg, plugin)
  writeConfig(cfg, dataDir)
  const runtime = syncRuntime ? syncPluginToRuntime(plugin, { home, allowNetworkClone }) : null
  const rt = safeInspectPluginRuntime(plugin, home)
  return { ...plugin, ...pluginRuntimeFields(rt), runtime }
}

export function updatePlugin(id, patch = {}, dataDir = getDataDir(), { syncRuntime = true, home = homedir(), allowNetworkClone = true } = {}) {
  const key = String(id || '').trim().toLowerCase()
  const cfg = loadConfig(dataDir)
  const map = getPluginsMap(cfg)
  const existing = map[key]
  if (!existing) {
    throw new Error(`Plugin "${key}" not found.`)
  }
  const updated = normalizePluginInput({ ...patch, id: existing.id }, existing)
  validatePluginRuntimePaths(updated, { home })
  map[key] = updated
  cfg.plugins = map
  syncRoutingOrder(cfg, updated, { remove: updated.kind !== 'backend' })
  writeConfig(cfg, dataDir)
  const runtime = syncRuntime ? syncPluginToRuntime(updated, { home, allowNetworkClone }) : null
  const rt = safeInspectPluginRuntime(updated, home)
  return { ...updated, ...pluginRuntimeFields(rt), runtime }
}

export function removePlugin(id, dataDir = getDataDir(), { syncRuntime = true, home = homedir(), uninstallOnly = false } = {}) {
  const key = String(id || '').trim().toLowerCase()
  const cfg = loadConfig(dataDir)
  const map = getPluginsMap(cfg)
  const existing = map[key]
  if (!existing) {
    throw new Error(`Plugin "${key}" not found.`)
  }
  if (syncRuntime) {
    uninstallPluginFromRuntime(existing, { home })
  }
  if (uninstallOnly && existing.builtInCatalog) {
    const updated = { ...existing, enabled: false, updatedAt: new Date().toISOString() }
    map[key] = updated
    cfg.plugins = map
    writeConfig(cfg, dataDir)
    const rt = safeInspectPluginRuntime(updated, home)
    return { ...updated, ...pluginRuntimeFields(rt), uninstalledOnly: true }
  }
  delete map[key]
  cfg.plugins = map
  if (existing.builtInCatalog) {
    const removedIds = new Set(Array.isArray(cfg.removedCatalogIds) ? cfg.removedCatalogIds : [])
    removedIds.add(key)
    cfg.removedCatalogIds = [...removedIds]
  }
  syncRoutingOrder(cfg, existing, { remove: true })
  writeConfig(cfg, dataDir)
  return existing
}

export function setPluginEnabled(id, enabled, dataDir = getDataDir(), opts = {}) {
  return updatePlugin(id, { enabled: Boolean(enabled) }, dataDir, opts)
}

export function togglePlugin(id, dataDir = getDataDir(), opts = {}) {
  const existing = getPlugin(id, dataDir, opts)
  if (!existing) {
    throw new Error(`Plugin "${String(id || '').trim().toLowerCase()}" not found.`)
  }
  return updatePlugin(existing.id, { enabled: !existing.enabled }, dataDir, opts)
}

export function getEnabledInstructionPlugins(cfg) {
  const map = getPluginsMap(cfg)
  return Object.values(map).filter((p) => p && p.enabled && p.instructions)
}

export function getBackendPluginsMap(cfg) {
  const map = getPluginsMap(cfg)
  const out = {}
  for (const [id, p] of Object.entries(map)) {
    if (p && p.kind === 'backend') {
      out[id] = {
        enabled: Boolean(p.enabled),
        vendor: p.vendor || id,
        kind: p.transport || 'openai-compatible',
        baseUrl: p.baseUrl || '',
        apiKeyEnv: p.apiKeyEnv || '',
        command: p.command || '',
        args: Array.isArray(p.args) ? p.args : [],
        model: p.model || '',
        models: p.models || { easy: '', medium: '', hard: '' },
        isPlugin: true,
        name: p.name || id,
      }
    }
  }
  return out
}
