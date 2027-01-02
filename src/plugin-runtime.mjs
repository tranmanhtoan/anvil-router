import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

function segment(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) {
    throw new Error('Invalid plugin or skill directory')
  }
  return id
}

export function validateSkillDirs(ids) {
  if (!Array.isArray(ids)) throw new Error('Expected skillDirs array')
  return Array.from(ids, segment)
}

export function validateCloneUrl(value) {
  if (value === '') return ''
  if (typeof value !== 'string' || !/^https:\/\/[^/\\\s]+(?:\/[^\\\s]*)?$/i.test(value)) {
    throw new Error('Expected HTTPS clone URL')
  }
  const url = new URL(value)
  if (url.username || url.password) throw new Error('Unexpected credentials in clone URL')
  return value
}

// All components are constants or validated segments. Reject even dangling links.
function runtimePath(home, ...parts) {
  let target = resolve(home)
  for (const part of parts) {
    target = join(target, part)
    if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Symlink in plugin runtime path')
    }
  }
  return target
}

function readJsonOrDefault(filePath, fallback = {}) {
  try {
    if (existsSync(filePath)) {
      return JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''))
    }
  } catch {
    // ignore malformed json
  }
  return structuredClone(fallback)
}

function writeJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8')
}

export function getRuntimePaths(plugin, home = homedir()) {
  const id = segment(plugin?.id)
  const mcpConfigPath = runtimePath(home, '.gemini', 'antigravity', 'mcp_config.json')
  const skillActiveDir = runtimePath(home, '.gemini', 'antigravity', 'skills', id)
  const skillDisabledDir = runtimePath(home, '.gemini', 'antigravity', 'skills', '.disabled', id)
  const configSkillActiveDir = runtimePath(home, '.gemini', 'config', 'skills', id)
  const configSkillDisabledDir = runtimePath(home, '.gemini', 'config', 'skills', '.disabled', id)
  const pluginActiveDir = runtimePath(home, '.gemini', 'config', 'plugins', id)
  const pluginDisabledDir = runtimePath(home, '.gemini', 'config', 'plugins', '.disabled', id)
  return {
    mcpConfigPath,
    skillActiveDir,
    skillDisabledDir,
    configSkillActiveDir,
    configSkillDisabledDir,
    pluginActiveDir,
    pluginDisabledDir,
  }
}

function getSkillDirs(plugin, home) {
  const dirs = validateSkillDirs(plugin.skillDirs ?? [])
  const ids = dirs.length ? dirs : [segment(plugin.id)]
  const agyBase = runtimePath(home, '.gemini', 'antigravity', 'skills')
  const cfgBase = runtimePath(home, '.gemini', 'config', 'skills')
  const useConfigBase = ids.some(
    (sid) => existsSync(runtimePath(cfgBase, sid)) || existsSync(runtimePath(cfgBase, '.disabled', sid)),
  )
  const base = useConfigBase ? cfgBase : agyBase
  return ids.map((sid) => ({
    id: sid,
    activeDir: runtimePath(base, sid),
    disabledDir: runtimePath(base, '.disabled', sid),
  }))
}

// Resolve only the runtime paths owned by this plugin kind, so unrelated IDE
// symlinks (e.g. mcp_config.json for a skill plugin) cannot block the plugin.
function runtimePathsForKind(plugin, home) {
  const id = segment(plugin?.id)
  if (plugin.kind === 'backend') return null
  if (plugin.kind === 'mcp') {
    return { mcpConfigPath: runtimePath(home, '.gemini', 'antigravity', 'mcp_config.json') }
  }
  if (plugin.kind === 'skill') {
    return { skillDirs: getSkillDirs(plugin, home) }
  }
  if (plugin.kind === 'plugin') {
    return {
      pluginActiveDir: runtimePath(home, '.gemini', 'config', 'plugins', id),
      pluginDisabledDir: runtimePath(home, '.gemini', 'config', 'plugins', '.disabled', id),
    }
  }
  return {}
}

// Preflight runtime path validation for a plugin's kind before config is persisted.
export function validatePluginRuntimePaths(plugin, { home = homedir() } = {}) {
  if (!plugin || !plugin.id) return
  runtimePathsForKind(plugin, home)
}

export function inspectPluginRuntime(plugin, { home = homedir() } = {}) {
  if (!plugin || !plugin.id) return { installed: false, active: false, path: '' }
  const paths = runtimePathsForKind(plugin, home)

  if (plugin.kind === 'mcp') {
    const cfg = readJsonOrDefault(paths.mcpConfigPath, { mcpServers: {} })
    const active = Boolean(cfg?.mcpServers?.[plugin.id])
    return { installed: active, active, path: paths.mcpConfigPath }
  }

  if (plugin.kind === 'skill') {
    const entries = paths.skillDirs
    const active = entries.some((e) => existsSync(e.activeDir))
    const cached = entries.some((e) => existsSync(e.disabledDir))
    const primary = entries[0]
    return {
      installed: active || cached,
      active,
      path: active ? primary.activeDir : cached ? primary.disabledDir : primary.activeDir,
    }
  }

  if (plugin.kind === 'plugin') {
    const active = existsSync(paths.pluginActiveDir)
    const cached = existsSync(paths.pluginDisabledDir)
    return {
      installed: active || cached,
      active,
      path: active ? paths.pluginActiveDir : cached ? paths.pluginDisabledDir : paths.pluginActiveDir,
    }
  }

  if (plugin.kind === 'backend') {
    return { installed: true, active: Boolean(plugin.enabled), path: 'config.json' }
  }

  return { installed: false, active: false, path: '' }
}

function buildSkillMarkdown(plugin) {
  const desc = (plugin.description || `Skill for ${plugin.name}`).replace(/\r?\n/g, ' ').trim()
  const body =
    plugin.instructions ||
    `Apply ${plugin.name} best practices whenever working on related tasks.\n\n${plugin.description || ''}`.trim()
  return [
    '---',
    `name: ${plugin.id}`,
    `description: "${desc.replace(/"/g, '\\"')}"`,
    '---',
    '',
    `# ${plugin.name}`,
    '',
    body,
    '',
  ].join('\n')
}

function safeMove(src, dest) {
  if (!existsSync(src)) return false
  mkdirSync(dirname(dest), { recursive: true })
  if (existsSync(dest)) throw new Error('Destination already exists. Both copies were preserved.')
  renameSync(src, dest)
  return true
}

/**
 * Applies a plugin's enabled/disabled state to the real Antigravity runtime on disk:
 * - mcp    -> ~/.gemini/antigravity/mcp_config.json (mcpServers[id])
 * - skill  -> ~/.gemini/antigravity/skills/<id>/SKILL.md (or .disabled/<id>)
 * - plugin -> ~/.gemini/config/plugins/<id>/ (or .disabled/<id>)
 */
export function syncPluginToRuntime(plugin, { home = homedir(), allowNetworkClone = true } = {}) {
  if (!plugin || !plugin.id || plugin.id === 'anvil-router') {
    return { synced: false, reason: 'skipped' }
  }
  try {
    const paths = runtimePathsForKind(plugin, home)
    if (plugin.kind === 'mcp') {
      const cfg = readJsonOrDefault(paths.mcpConfigPath, { mcpServers: {} })
      if (!cfg.mcpServers || typeof cfg.mcpServers !== 'object') cfg.mcpServers = {}
      if (plugin.enabled) {
        const entry = plugin.command
          ? { command: plugin.command, args: Array.isArray(plugin.args) ? plugin.args : [] }
          : plugin.baseUrl
            ? { serverUrl: plugin.baseUrl }
            : null
        if (!entry) return { synced: false, reason: 'MCP plugin needs command or baseUrl' }
        cfg.mcpServers[plugin.id] = entry
      } else {
        delete cfg.mcpServers[plugin.id]
      }
      writeJson(paths.mcpConfigPath, cfg)
      return { synced: true, path: paths.mcpConfigPath, active: plugin.enabled }
    }

    if (plugin.kind === 'skill') {
      const entries = paths.skillDirs
      if (plugin.enabled) {
        let anyRestoredOrPresent = false
        for (const entry of entries) {
          if (existsSync(entry.activeDir)) {
            anyRestoredOrPresent = true
          } else if (existsSync(entry.disabledDir)) {
            safeMove(entry.disabledDir, entry.activeDir)
            anyRestoredOrPresent = true
          }
        }
        if (!anyRestoredOrPresent) {
          const primary = entries[0]
          mkdirSync(primary.activeDir, { recursive: true })
          writeFileSync(runtimePath(primary.activeDir, 'SKILL.md'), buildSkillMarkdown(plugin), 'utf8')
        }
        return { synced: true, path: entries[0].activeDir, active: true }
      } else {
        for (const entry of entries) {
          if (existsSync(entry.activeDir)) {
            safeMove(entry.activeDir, entry.disabledDir)
          }
        }
        return { synced: true, path: entries[0].disabledDir, active: false }
      }
    }

    if (plugin.kind === 'plugin') {
      if (plugin.enabled) {
        if (!existsSync(paths.pluginActiveDir)) {
          if (existsSync(paths.pluginDisabledDir)) {
            safeMove(paths.pluginDisabledDir, paths.pluginActiveDir)
          } else {
            let cloned = false
            if (allowNetworkClone && plugin.gitCloneUrl) {
              const url = validateCloneUrl(plugin.gitCloneUrl)
              try {
                mkdirSync(dirname(paths.pluginActiveDir), { recursive: true })
                execFileSync('git', ['clone', '--depth', '1', '--', url, paths.pluginActiveDir], {
                  stdio: 'ignore',
                  timeout: 30000,
                })
                cloned = existsSync(paths.pluginActiveDir)
              } catch {
                throw new Error('Plugin clone failed')
              }
            }
            if (!cloned) {
              mkdirSync(runtimePath(paths.pluginActiveDir, 'rules'), { recursive: true })
              writeJson(runtimePath(paths.pluginActiveDir, 'plugin.json'), {
                name: plugin.id,
                displayName: plugin.name,
                version: '1.0.0',
                description: plugin.description || plugin.name,
              })
              writeFileSync(
                runtimePath(paths.pluginActiveDir, 'rules', 'AGENTS.md'),
                `# ${plugin.name}\n\n${plugin.instructions || plugin.description || ''}\n`,
                'utf8',
              )
            }
          }
        }
        return { synced: true, path: paths.pluginActiveDir, active: true }
      } else {
        if (existsSync(paths.pluginActiveDir)) {
          safeMove(paths.pluginActiveDir, paths.pluginDisabledDir)
        }
        return { synced: true, path: paths.pluginDisabledDir, active: false }
      }
    }

    return { synced: true, path: 'config.json', active: Boolean(plugin.enabled) }
  } catch (err) {
    return { synced: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function uninstallPluginFromRuntime(plugin, { home = homedir() } = {}) {
  if (!plugin || !plugin.id || plugin.id === 'anvil-router') {
    return { removed: false }
  }
  try {
    const paths = runtimePathsForKind(plugin, home)
    if (plugin.kind === 'mcp') {
      if (existsSync(paths.mcpConfigPath)) {
        const cfg = readJsonOrDefault(paths.mcpConfigPath, { mcpServers: {} })
        if (cfg.mcpServers && cfg.mcpServers[plugin.id]) {
          delete cfg.mcpServers[plugin.id]
          writeJson(paths.mcpConfigPath, cfg)
        }
      }
      return { removed: true, path: paths.mcpConfigPath }
    }
    if (plugin.kind === 'skill') {
      const entries = paths.skillDirs
      for (const entry of entries) {
        if (existsSync(entry.activeDir)) rmSync(entry.activeDir, { recursive: true, force: true })
        if (existsSync(entry.disabledDir)) rmSync(entry.disabledDir, { recursive: true, force: true })
      }
      return { removed: true, path: entries[0].activeDir }
    }
    if (plugin.kind === 'plugin') {
      if (existsSync(paths.pluginActiveDir)) rmSync(paths.pluginActiveDir, { recursive: true, force: true })
      if (existsSync(paths.pluginDisabledDir)) rmSync(paths.pluginDisabledDir, { recursive: true, force: true })
      return { removed: true, path: paths.pluginActiveDir }
    }
    return { removed: true }
  } catch (err) {
    return { removed: false, error: err instanceof Error ? err.message : String(err) }
  }
}
