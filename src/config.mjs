import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, normalize, resolve, sep } from 'node:path'

const IS_WIN = process.platform === 'win32'

export const DEFAULT_DATA_DIR = join(homedir(), '.anvil-router')

export function getDataDir(override) {
  return override || process.env.ANVIL_ROUTER_DATA_DIR || DEFAULT_DATA_DIR
}

export const DEFAULT_CONFIG = {
  enabled: true,
  writeMode: false,
  dlpMode: 'redact', // 'redact' | 'local-only' | 'block'
  language: 'vi', // 'vi' | 'en'
  compactMode: false,
  reserveGuard: true,
  reservePercent: 20,
  priorityMode: false,
  repoUrl: 'https://github.com/tranmanhtoan/anvil-router',
  allowLocalToCloudFailover: false, // Ported from Anvil AC 34: local never leaks to cloud unless explicitly allowed
  // Cloud-first across all tiers, Local LLM as final fallback
  routingOrder: ['codex', 'claude', 'openai', 'anthropic', 'local'],
  timeoutMs: 120000,
  backends: {
    codex: {
      enabled: true,
      vendor: 'openai',
      kind: 'cli',
      command: 'codex',
      models: { easy: '', medium: '', hard: '' },
    },
    claude: {
      enabled: true,
      vendor: 'anthropic',
      kind: 'cli',
      command: 'claude',
      models: { easy: '', medium: '', hard: '' },
    },
    openai: {
      enabled: false,
      vendor: 'openai',
      kind: 'api',
      baseUrl: 'https://api.openai.com/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
      models: { easy: 'gpt-4o-mini', medium: 'gpt-4o', hard: 'gpt-4o' },
    },
    anthropic: {
      enabled: false,
      vendor: 'anthropic',
      kind: 'api',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      models: { easy: 'claude-3-5-haiku-latest', medium: 'claude-sonnet-4-20250514', hard: 'claude-sonnet-4-20250514' },
    },
    local: {
      enabled: true,
      vendor: 'local',
      kind: 'local',
      baseUrl: '', // Empty = auto-probe LM Studio (1234), Ollama (11434), vLLM (8000), oMLX (8080)
      model: '',   // Empty = pick first model from /v1/models
      probeUrls: [
        'http://127.0.0.1:1234/v1',
        'http://127.0.0.1:11434/v1',
        'http://127.0.0.1:8000/v1',
        'http://127.0.0.1:8080/v1',
      ],
    },
  },
}

export function ensureDataDir(dataDir = getDataDir()) {
  mkdirSync(dataDir, { recursive: true })
  return dataDir
}

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return structuredClone(base)
  const out = structuredClone(base)
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v)
    } else if (v !== undefined) {
      out[k] = structuredClone(v)
    }
  }
  return out
}

export function loadConfig(dataDir = getDataDir()) {
  const cfgPath = join(dataDir, 'config.json')
  try {
    if (existsSync(cfgPath)) {
      const raw = JSON.parse(readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''))
      return deepMerge(DEFAULT_CONFIG, raw)
    }
  } catch {
    // Fallback to defaults if config is malformed
  }
  return structuredClone(DEFAULT_CONFIG)
}

export function saveConfig(patch, dataDir = getDataDir()) {
  ensureDataDir(dataDir)
  const current = loadConfig(dataDir)
  const next = deepMerge(current, patch)
  const cfgPath = join(dataDir, 'config.json')
  writeFileSync(cfgPath, JSON.stringify(next, null, 2) + '\n', 'utf8')
  return next
}

export function normForCompare(p) {
  let abs = resolve(String(p))
  try {
    if (existsSync(abs)) abs = realpathSync(abs)
  } catch {
    // Keep resolved path
  }
  abs = normalize(abs).replace(/[\\/]+$/, '')
  return IS_WIN ? abs.toLowerCase() : abs
}

export function isInsideOrEqual(target, root) {
  const t = normForCompare(target)
  const r = normForCompare(root)
  if (!r) return false
  return t === r || t.startsWith(r + sep)
}

export function validateWorkspaceCwd(cwd, allowedWorkspaces, dataDir = getDataDir()) {
  const target = cwd ? resolve(String(cwd)) : (Array.isArray(allowedWorkspaces) && allowedWorkspaces[0] ? resolve(String(allowedWorkspaces[0])) : process.cwd())
  if (isInsideOrEqual(target, dataDir)) {
    throw new Error(`Unsafe path rejected: cwd cannot target router data dir (${dataDir})`)
  }
  if (Array.isArray(allowedWorkspaces) && allowedWorkspaces.length > 0) {
    const inside = allowedWorkspaces.some((ws) => ws && isInsideOrEqual(target, ws))
    if (!inside) {
      throw new Error(`Unsafe path rejected: cwd (${target}) is outside allowed workspacePaths`)
    }
  }
  return target
}
