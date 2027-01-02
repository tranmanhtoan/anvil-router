import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

function readJsonSafe(filePath, fallback = null) {
  try {
    if (existsSync(filePath)) {
      return JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''))
    }
  } catch {
    // ignore malformed or unreadable json
  }
  return fallback
}

function writeJsonSafe(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8')
}

function listSubdirs(dirPath) {
  try {
    if (!existsSync(dirPath)) return []
    return readdirSync(dirPath)
      .filter((name) => name && !name.startsWith('.'))
      .filter((name) => {
        try {
          return statSync(join(dirPath, name)).isDirectory()
        } catch {
          return false
        }
      })
  } catch {
    return []
  }
}

function parseSkillFrontmatter(skillDir, fallbackId) {
  const skillFile = join(skillDir, 'SKILL.md')
  let name = fallbackId
  let description = ''
  try {
    if (existsSync(skillFile)) {
      const text = readFileSync(skillFile, 'utf8')
      const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
      if (fmMatch) {
        const fm = fmMatch[1]
        const nameMatch = fm.match(/^name:\s*["']?(.+?)["']?\s*$/m)
        if (nameMatch) name = nameMatch[1].trim()
        const descSingle = fm.match(/^description:\s*(?!>|[\|])["']?(.+?)["']?\s*$/m)
        if (descSingle) {
          description = descSingle[1].trim()
        } else {
          const descBlock = fm.match(/^description:\s*[>|]-?\r?\n((?:[ \t]+.+\r?\n?)+)/m)
          if (descBlock) {
            description = descBlock[1]
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
              .join(' ')
          }
        }
      }
    }
  } catch {
    // ignore unreadable SKILL.md
  }
  return { name, description }
}

function parsePluginManifest(pluginDir, fallbackId) {
  const manifest = readJsonSafe(join(pluginDir, 'plugin.json'), null)
  const name = String(manifest?.displayName || manifest?.name || fallbackId).trim()
  const description = String(manifest?.description || '').trim()
  const version = manifest?.version ? `v${manifest.version}` : ''
  return { name, description, meta: version }
}

function scanDirExtensions({ ide, kind, sourceKey, baseDir }) {
  const items = []
  const seen = new Set()
  const disabledRoot = join(baseDir, '.disabled')

  const addEntry = (id, enabled, fullPath) => {
    if (seen.has(id)) return
    seen.add(id)
    const info = kind === 'plugin' ? parsePluginManifest(fullPath, id) : parseSkillFrontmatter(fullPath, id)
    items.push({
      uid: `${ide}:${kind}:${sourceKey}:${id}`,
      id,
      name: info.name || id,
      kind,
      ide,
      sourceKey,
      enabled,
      protected: id === 'anvil-router',
      description: info.description || '',
      meta: info.meta || '',
      path: fullPath,
      _baseDir: baseDir,
    })
  }

  for (const id of listSubdirs(baseDir)) {
    addEntry(id, true, join(baseDir, id))
  }
  for (const id of listSubdirs(disabledRoot)) {
    addEntry(id, false, join(disabledRoot, id))
  }
  return items
}

function describeMcpEntry(entry) {
  if (!entry || typeof entry !== 'object') return ''
  if (entry.command) {
    const args = Array.isArray(entry.args) ? entry.args.join(' ') : ''
    return `${entry.command}${args ? ` ${args}` : ''}`
  }
  if (entry.serverUrl || entry.url) return String(entry.serverUrl || entry.url)
  return ''
}

function scanJsonMcpFile({ ide, sourceKey, filePath }) {
  const data = readJsonSafe(filePath, null)
  if (!data || typeof data !== 'object') return []
  const items = []
  const seen = new Set()

  const activeMap = data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers : {}
  for (const [id, entry] of Object.entries(activeMap)) {
    seen.add(id)
    items.push({
      uid: `${ide}:mcp:${sourceKey}:${id}`,
      id,
      name: id,
      kind: 'mcp',
      ide,
      sourceKey,
      enabled: true,
      protected: id === 'anvil-router' || id === 'anvil_router',
      description: '',
      meta: describeMcpEntry(entry),
      path: filePath,
    })
  }

  const disabledMap = data._disabledMcpServers && typeof data._disabledMcpServers === 'object' ? data._disabledMcpServers : {}
  for (const [id, entry] of Object.entries(disabledMap)) {
    if (seen.has(id)) continue
    items.push({
      uid: `${ide}:mcp:${sourceKey}:${id}`,
      id,
      name: id,
      kind: 'mcp',
      ide,
      sourceKey,
      enabled: false,
      protected: id === 'anvil-router' || id === 'anvil_router',
      description: '',
      meta: describeMcpEntry(entry),
      path: filePath,
    })
  }

  return items
}

function scanCodexTomlMcp(filePath) {
  let text = ''
  try {
    if (!existsSync(filePath)) return []
    text = readFileSync(filePath, 'utf8')
  } catch {
    return []
  }

  const items = []
  const sectionRe = /\[mcp_servers\.([^\]]+)\]([\s\S]*?)(?=\n\[|$)/g
  let match
  while ((match = sectionRe.exec(text)) !== null) {
    const id = match[1].trim()
    if (id.includes('.') && !/^["'].+["']$/.test(id)) continue
    const body = match[2] || ''
    const disabledMatch = body.match(/^\s*enabled\s*=\s*false\s*$/m)
    const cmdMatch = body.match(/^\s*command\s*=\s*"([^"]+)"/m)
    items.push({
      uid: `codex:mcp:codex-toml:${id}`,
      id,
      name: id,
      kind: 'mcp',
      ide: 'codex',
      sourceKey: 'codex-toml',
      enabled: !disabledMatch,
      protected: id === 'anvil_router' || id === 'anvil-router',
      description: '',
      meta: cmdMatch ? cmdMatch[1] : '',
      path: filePath,
    })
  }
  return items
}

function safeMoveDir(src, dest) {
  if (!existsSync(src)) return false
  mkdirSync(dirname(dest), { recursive: true })
  if (existsSync(dest)) throw new Error('Destination already exists. Both copies were preserved.')
  renameSync(src, dest)
  return true
}

function toggleCodexTomlEntry(filePath, id, targetEnabled) {
  const text = existsSync(filePath) ? readFileSync(filePath, 'utf8') : ''
  const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const sectionRe = new RegExp(`(\\[mcp_servers\\.${escapedId}\\])([\\s\\S]*?)(?=\\n\\[|$)`)
  const next = text.replace(sectionRe, (_full, header, body) => {
    const lines = body
      .split(/\r?\n/)
      .filter((line) => !/^\s*enabled\s*=\s*(?:true|false)\s*$/.test(line))
    if (targetEnabled) {
      return `${header}${lines.join('\n')}`
    }
    const rest = lines.filter((l, idx) => !(idx === 0 && l === ''))
    return `${header}\nenabled = false\n${rest.join('\n')}`
  })
  writeFileSync(filePath, next, 'utf8')
}

export function discoverInstalledExtensions({ home = homedir() } = {}) {
  const all = [
    // Antigravity plugins, skills, and MCPs
    ...scanDirExtensions({
      ide: 'antigravity',
      kind: 'plugin',
      sourceKey: 'gemini-plugins',
      baseDir: join(home, '.gemini', 'config', 'plugins'),
    }),
    ...scanDirExtensions({
      ide: 'antigravity',
      kind: 'skill',
      sourceKey: 'agy-skills',
      baseDir: join(home, '.gemini', 'antigravity', 'skills'),
    }),
    ...scanDirExtensions({
      ide: 'antigravity',
      kind: 'skill',
      sourceKey: 'gemini-skills',
      baseDir: join(home, '.gemini', 'config', 'skills'),
    }),
    ...scanDirExtensions({
      ide: 'antigravity',
      kind: 'skill',
      sourceKey: 'agents-skills',
      baseDir: join(home, '.agents', 'skills'),
    }),
    ...scanJsonMcpFile({
      ide: 'antigravity',
      sourceKey: 'agy-mcp',
      filePath: join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    }),

    // Cursor MCPs & Skills
    ...scanJsonMcpFile({
      ide: 'cursor',
      sourceKey: 'cursor-mcp',
      filePath: join(home, '.cursor', 'mcp.json'),
    }),
    ...scanDirExtensions({
      ide: 'cursor',
      kind: 'skill',
      sourceKey: 'cursor-skills',
      baseDir: join(home, '.cursor', 'skills'),
    }),

    // Claude Code MCPs & Skills
    ...scanJsonMcpFile({
      ide: 'claude-code',
      sourceKey: 'claude-mcp',
      filePath: join(home, '.claude.json'),
    }),
    ...scanDirExtensions({
      ide: 'claude-code',
      kind: 'skill',
      sourceKey: 'claude-skills',
      baseDir: join(home, '.claude', 'skills'),
    }),

    // Kiro MCPs
    ...scanJsonMcpFile({
      ide: 'kiro',
      sourceKey: 'kiro-mcp',
      filePath: join(home, '.kiro', 'settings', 'mcp.json'),
    }),

    ...scanDirExtensions({
      ide: 'codex', kind: 'skill', sourceKey: 'codex-skills', baseDir: join(home, '.codex', 'skills'),
    }),
    // Codex CLI MCPs
    ...scanCodexTomlMcp(join(home, '.codex', 'config.toml')),
  ]

  const kindRank = { plugin: 0, mcp: 1, skill: 2 }
  return all
    .map(({ _baseDir, ...pub }) => pub)
    .sort((a, b) => {
      if (a.ide !== b.ide) return a.ide.localeCompare(b.ide)
      if (a.kind !== b.kind) return (kindRank[a.kind] ?? 9) - (kindRank[b.kind] ?? 9)
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
      return a.name.localeCompare(b.name)
    })
}

export function toggleInstalledExtension(uid, { home = homedir(), enabled } = {}) {
  const list = discoverInstalledExtensions({ home })
  const item = list.find((x) => x.uid === uid)
  if (!item) {
    throw new Error(`Installed extension "${uid}" not found.`)
  }
  if (item.protected) {
    throw new Error(`"${item.name}" is protected and cannot be disabled from Anvil Router.`)
  }

  const targetEnabled = enabled !== undefined ? Boolean(enabled) : !item.enabled
  if (targetEnabled === item.enabled) {
    return item
  }

  if (item.kind === 'plugin' || item.kind === 'skill') {
    const baseDir = item.enabled ? dirname(item.path) : dirname(dirname(item.path))
    const activeDir = join(baseDir, item.id)
    const disabledDir = join(baseDir, '.disabled', item.id)
    if (targetEnabled) {
      safeMoveDir(disabledDir, activeDir)
    } else {
      safeMoveDir(activeDir, disabledDir)
    }
    return { ...item, enabled: targetEnabled, path: targetEnabled ? activeDir : disabledDir }
  }

  if (item.kind === 'mcp' && item.sourceKey === 'codex-toml') {
    toggleCodexTomlEntry(item.path, item.id, targetEnabled)
    return { ...item, enabled: targetEnabled }
  }

  if (item.kind === 'mcp') {
    const data = readJsonSafe(item.path, { mcpServers: {} }) || { mcpServers: {} }
    if (!data.mcpServers || typeof data.mcpServers !== 'object') data.mcpServers = {}
    if (!data._disabledMcpServers || typeof data._disabledMcpServers !== 'object') data._disabledMcpServers = {}

    if (targetEnabled) {
      if (data._disabledMcpServers[item.id] !== undefined) {
        data.mcpServers[item.id] = data._disabledMcpServers[item.id]
        delete data._disabledMcpServers[item.id]
      }
    } else if (data.mcpServers[item.id] !== undefined) {
      data._disabledMcpServers[item.id] = data.mcpServers[item.id]
      delete data.mcpServers[item.id]
    }
    if (Object.keys(data._disabledMcpServers).length === 0) {
      delete data._disabledMcpServers
    }
    writeJsonSafe(item.path, data)
    return { ...item, enabled: targetEnabled }
  }

  return item
}
