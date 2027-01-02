import { existsSync, readFileSync, writeFileSync, cpSync, mkdirSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDataDir, loadConfig, saveConfig } from './config.mjs'
import { HealthStore } from './health.mjs'
import { discoverInstalledExtensions, toggleInstalledExtension } from './ide-discovery.mjs'
import { getInstallStatus, installTargets, uninstallTarget } from './installers.mjs'
import { addPlugin, getBackendPluginsMap, listPlugins, normalizePluginInput, setPluginEnabled } from './plugins.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))

export function inventory(dataDir = getDataDir(), home = homedir()) {
  return {
    installedExtensions: discoverInstalledExtensions({ home }).map(({ uid, id, name, kind, ide, enabled, protected: locked, description }) =>
      ({ uid, id, name, kind, ide, enabled, protected: locked, description })),
    plugins: listPlugins(dataDir, { home }).map(({ id, name, kind, enabled, description }) => ({ id, name, kind, enabled, description })),
    ideStatus: getInstallStatus({ home }).map(({ target, installed, path }) =>
      ({ target, installed, protected: resolve(path) === resolve(root) })),
    extensionsLoaded: true,
    pluginsLoaded: true,
  }
}

function settingPatch(id, value) {
  if (id === 'sandbox' && ['auto', 'off', 'required'].includes(value)) return { sandbox: value }
  if (id === 'dlpMode' && ['block', 'local-only', 'redact'].includes(value)) return { dlpMode: value }
  if (id === 'language' && ['vi', 'en'].includes(value)) return { language: value }
  if (typeof value === 'boolean') {
    if (['enabled', 'writeMode', 'reserveGuard', 'priorityMode'].includes(id)) return { [id]: value }
    if (['autoRouting', 'cache', 'mcpProxy'].includes(id)) return { [id]: { enabled: value } }
    if (['liveQuota', 'localProbe', 'autoRefresh', 'ideDiscovery'].includes(id)) return { features: { [id]: value } }
  }
  throw new Error('Unsupported setting or value')
}

function pluginInput(input) {
  const fields = ['id', 'name', 'kind', 'description', 'transport', 'baseUrl', 'command', 'args', 'apiKeyEnv', 'model']
  const data = {}
  for (const key of fields) {
    const v = input?.[key] ?? ''
    if (typeof v !== 'string' || /[\p{Cc}\p{Cf}]/u.test(v)) throw new Error('Invalid field')
    data[key] = v.trim()
  }
  if (JSON.stringify(data).length > 700) throw new Error('Plugin details too long')
  if (data.apiKeyEnv && !/^[A-Z_][A-Z_0-9]*$/.test(data.apiKeyEnv)) throw new Error('Use an environment variable name only')
  if (data.kind === 'mcp' && !data.command && !data.baseUrl) throw new Error('MCP needs a command or URL')
  if (data.baseUrl && (new URL(data.baseUrl).password || new URL(data.baseUrl).username)) throw new Error('Credentials are not allowed in URLs')
  return normalizePluginInput({ ...data, enabled: true })
}

export function backupConfig(path) {
  if (!existsSync(path)) return
  const bytes = readFileSync(path)
  if (path.endsWith('.json')) {
    try {
      const data = JSON.parse(bytes.toString().replace(/^\uFEFF/, ''))
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error()
    } catch {
      throw new Error('Invalid configuration. File preserved.')
    }
  }
  const tmp = path + '.anvil.tmp-' + process.pid
  writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx' })
  renameSync(tmp, path + '.anvil.bak')
}

// Only the trusted worker calls this directly. MCP must first obtain native approval.
export function applyControl({ action, id, value, plugin }, dataDir = getDataDir(), home = homedir()) {
  const cfg = loadConfig(dataDir)
  const backup = () => backupConfig(join(dataDir, 'config.json'))
  if (action === 'setting') {
    const patch = settingPatch(id, value)
    backup()
    saveConfig(patch, dataDir)
    return
  }
  if (typeof id !== 'string' || !id || ['__proto__', 'constructor', 'prototype', 'anvil-router', 'anvil_router'].includes(id)) throw new Error('Invalid target')
  if (['promote', 'reset', 'backend'].includes(action)) {
    if (!Object.hasOwn(cfg.backends, id) && !Object.hasOwn(getBackendPluginsMap(cfg), id)) throw new Error('Unknown backend')
    if (action === 'reset') return new HealthStore(dataDir).reset(id)
    if (action === 'promote') {
      backup()
      saveConfig({ routingOrder: [id, ...cfg.routingOrder.filter(x => x !== id)] }, dataDir)
      return
    }
    if (!Object.hasOwn(cfg.backends, id)) action = 'catalog'
  }
  if (typeof value !== 'boolean') throw new Error('Expected enabled state')
  if (action === 'backend') {
    backup()
    saveConfig({ backends: { [id]: { enabled: value } }, manualBackends: { [id]: value } }, dataDir)
  } else if (action === 'extension') {
    const item = discoverInstalledExtensions({ home }).find(x => x.uid === id)
    if (!item || item.protected) throw new Error('Unknown or protected extension')
    if (item.kind === 'mcp') backupConfig(item.path)
    toggleInstalledExtension(id, { home, enabled: value })
  } else if (action === 'ide') {
    const target = getInstallStatus({ home }).find(x => x.target === id)
    if (!target || resolve(target.path) === resolve(root)) throw new Error('Unknown or active host')
    if (target.installed === value) return
    if (id !== 'antigravity') backupConfig(target.path)
    else if (existsSync(target.path)) {
      const dir = join(dataDir, 'backups')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      cpSync(target.path, join(dir, 'antigravity-' + Date.now()), { recursive: true })
    }
    if (value) installTargets([id], { projectRoot: root, home, dryRun: false })
    else uninstallTarget(id, { home })
  } else if (action === 'catalog' || action === 'add') {
    if (action === 'add' && value !== true) throw new Error('New plugins must be explicitly enabled')
    const entry = action === 'add' ? pluginInput(plugin) : listPlugins(dataDir, { home }).find(p => p.id === id)
    if (!entry || entry.id !== id) throw new Error('Invalid catalog ID')
    if (action === 'add' && discoverInstalledExtensions({ home }).some(x => x.ide === 'antigravity' && x.id === id && x.kind === entry.kind)) throw new Error('Already installed')
    backup()
    if (entry.kind === 'mcp') backupConfig(join(home, '.gemini', 'antigravity', 'mcp_config.json'))
    const result = action === 'add' ? addPlugin(entry, dataDir, { home }) : setPluginEnabled(id, value, dataDir, { home })
    if (!result.runtime?.synced) throw new Error(result.runtime?.error || result.runtime?.reason || 'Runtime sync failed')
  } else throw new Error('Unknown action')
}
