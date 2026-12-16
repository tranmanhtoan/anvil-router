import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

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
  const id = String(plugin?.id || '').trim()
  const mcpConfigPath = join(home, '.gemini', 'antigravity', 'mcp_config.json')
  const skillActiveDir = join(home, '.gemini', 'antigravity', 'skills', id)
  const skillDisabledDir = join(home, '.gemini', 'antigravity', 'skills', '.disabled', id)
  const configSkillActiveDir = join(home, '.gemini', 'config', 'skills', id)
  const configSkillDisabledDir = join(home, '.gemini', 'config', 'skills', '.disabled', id)
  const pluginActiveDir = join(home, '.gemini', 'config', 'plugins', id)
  const pluginDisabledDir = join(home, '.gemini', 'config', 'plugins', '.disabled', id)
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
  const ids = Array.isArray(plugin?.skillDirs) && plugin.skillDirs.length > 0 ? plugin.skillDirs : [plugin.id]
  const agyBase = join(home, '.gemini', 'antigravity', 'skills')
  const cfgBase = join(home, '.gemini', 'config', 'skills')
  const useConfigBase = ids.some(
    (sid) => existsSync(join(cfgBase, sid)) || existsSync(join(cfgBase, '.disabled', sid)),
  )
  const base = useConfigBase ? cfgBase : agyBase
  return ids.map((sid) => ({
    id: sid,
    activeDir: join(base, sid),
    disabledDir: join(base, '.disabled', sid),
  }))
}

export function inspectPluginRuntime(plugin, { home = homedir() } = {}) {
  if (!plugin || !plugin.id) return { installed: false, active: false, path: '' }
  const paths = getRuntimePaths(plugin, home)

  if (plugin.kind === 'mcp') {
    const cfg = readJsonOrDefault(paths.mcpConfigPath, { mcpServers: {} })
    const active = Boolean(cfg?.mcpServers?.[plugin.id])
    return { installed: active, active, path: paths.mcpConfigPath }
  }

  if (plugin.kind === 'skill') {
    const entries = getSkillDirs(plugin, home)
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
  if (existsSync(dest)) rmSync(dest, { recursive: true, force: true })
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
  const paths = getRuntimePaths(plugin, home)

  try {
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
      const entries = getSkillDirs(plugin, home)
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
          writeFileSync(join(primary.activeDir, 'SKILL.md'), buildSkillMarkdown(plugin), 'utf8')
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
              try {
                mkdirSync(dirname(paths.pluginActiveDir), { recursive: true })
                execFileSync('git', ['clone', '--depth', '1', plugin.gitCloneUrl, paths.pluginActiveDir], {
                  stdio: 'ignore',
                  timeout: 30000,
                })
                cloned = existsSync(paths.pluginActiveDir)
              } catch {
                cloned = false
              }
            }
            if (!cloned) {
              mkdirSync(join(paths.pluginActiveDir, 'rules'), { recursive: true })
              writeJson(join(paths.pluginActiveDir, 'plugin.json'), {
                name: plugin.id,
                displayName: plugin.name,
                version: '1.0.0',
                description: plugin.description || plugin.name,
              })
              writeFileSync(
                join(paths.pluginActiveDir, 'rules', 'AGENTS.md'),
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
  const paths = getRuntimePaths(plugin, home)
  try {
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
      const entries = getSkillDirs(plugin, home)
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
