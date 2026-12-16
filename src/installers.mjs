import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const SUPPORTED_TARGETS = ['antigravity', 'cursor', 'claude-code', 'codex', 'kiro']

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

function buildMcpEntry(projectRoot) {
  return {
    command: 'node',
    args: [resolve(projectRoot, 'bin', 'mcp-server.mjs')],
  }
}

export function upsertCodexToml(existingToml, serverPath) {
  const escaped = serverPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const block = [
    '[mcp_servers.anvil_router]',
    'command = "node"',
    `args = ["${escaped}"]`,
  ].join('\n')

  const sectionRe = /\[mcp_servers\.anvil_router\][\s\S]*?(?=\n\[|$)/m
  if (sectionRe.test(existingToml)) {
    return existingToml.replace(sectionRe, block)
  }
  const trimmed = existingToml.trimEnd()
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`
}

export function planInstall(target, { projectRoot, home = homedir() }) {
  const mcpEntry = buildMcpEntry(projectRoot)
  const serverPath = mcpEntry.args[0]

  if (target === 'antigravity') {
    const dest = join(home, '.gemini', 'config', 'plugins', 'anvil-router')
    return {
      target,
      kind: 'plugin-copy',
      path: dest,
      source: resolve(projectRoot),
      preview: `Sync plugin bundle -> ${dest} (plugin.json, mcp_config.json, hooks.json, rules/, app/, bin/, src/)`,
    }
  }

  if (target === 'cursor') {
    const filePath = join(home, '.cursor', 'mcp.json')
    const current = readJsonOrDefault(filePath, { mcpServers: {} })
    const next = { ...current, mcpServers: { ...(current.mcpServers || {}), 'anvil-router': mcpEntry } }
    return { target, kind: 'json', path: filePath, content: JSON.stringify(next, null, 2) + '\n', preview: JSON.stringify({ mcpServers: { 'anvil-router': mcpEntry } }, null, 2) }
  }

  if (target === 'claude-code') {
    const filePath = join(home, '.claude.json')
    const current = readJsonOrDefault(filePath, {})
    const next = { ...current, mcpServers: { ...(current.mcpServers || {}), 'anvil-router': mcpEntry } }
    return { target, kind: 'json', path: filePath, content: JSON.stringify(next, null, 2) + '\n', preview: JSON.stringify({ mcpServers: { 'anvil-router': mcpEntry } }, null, 2) }
  }

  if (target === 'kiro') {
    const filePath = join(home, '.kiro', 'settings', 'mcp.json')
    const current = readJsonOrDefault(filePath, { mcpServers: {} })
    const next = { ...current, mcpServers: { ...(current.mcpServers || {}), 'anvil-router': mcpEntry } }
    return { target, kind: 'json', path: filePath, content: JSON.stringify(next, null, 2) + '\n', preview: JSON.stringify({ mcpServers: { 'anvil-router': mcpEntry } }, null, 2) }
  }

  if (target === 'codex') {
    const filePath = join(home, '.codex', 'config.toml')
    const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : ''
    const next = upsertCodexToml(existing, serverPath)
    return {
      target,
      kind: 'toml',
      path: filePath,
      content: next,
      preview: `[mcp_servers.anvil_router]\ncommand = "node"\nargs = ["${serverPath}"]`,
    }
  }

  throw new Error(`Unsupported target "${target}". Supported: ${SUPPORTED_TARGETS.join(', ')}, all`)
}

export function applyInstallPlan(plan, { dryRun = true } = {}) {
  if (dryRun) {
    return { ...plan, applied: false, dryRun: true }
  }

  if (plan.kind === 'plugin-copy') {
    mkdirSync(plan.path, { recursive: true })
    const items = ['package.json', 'plugin.json', 'mcp_config.json', 'hooks.json', 'assets', 'menubar', 'rules', 'app', 'bin', 'src']
    for (const item of items) {
      const src = join(plan.source, item)
      if (existsSync(src)) {
        cpSync(src, join(plan.path, item), { recursive: true, force: true })
      }
    }
    return { ...plan, applied: true, dryRun: false }
  }

  mkdirSync(dirname(plan.path), { recursive: true })
  writeFileSync(plan.path, plan.content, 'utf8')
  return { ...plan, applied: true, dryRun: false }
}

export function installTargets(targets, { projectRoot, home = homedir(), dryRun = true }) {
  const resolved = targets.includes('all') ? SUPPORTED_TARGETS : targets
  return resolved.map((t) => applyInstallPlan(planInstall(t, { projectRoot, home }), { dryRun }))
}

export function getInstallStatus({ home = homedir() } = {}) {
  return SUPPORTED_TARGETS.map((target) => {
    if (target === 'antigravity') {
      const p = join(home, '.gemini', 'config', 'plugins', 'anvil-router', 'plugin.json')
      return { target, installed: existsSync(p), path: dirname(p) }
    }
    if (target === 'cursor') {
      const p = join(home, '.cursor', 'mcp.json')
      const j = readJsonOrDefault(p, {})
      return { target, installed: Boolean(j?.mcpServers?.['anvil-router']), path: p }
    }
    if (target === 'claude-code') {
      const p = join(home, '.claude.json')
      const j = readJsonOrDefault(p, {})
      return { target, installed: Boolean(j?.mcpServers?.['anvil-router']), path: p }
    }
    if (target === 'kiro') {
      const p = join(home, '.kiro', 'settings', 'mcp.json')
      const j = readJsonOrDefault(p, {})
      return { target, installed: Boolean(j?.mcpServers?.['anvil-router']), path: p }
    }
    if (target === 'codex') {
      const p = join(home, '.codex', 'config.toml')
      let txt = ''
      try {
        if (existsSync(p)) txt = readFileSync(p, 'utf8')
      } catch {
        // ignore unreadable config
      }
      return { target, installed: /\[mcp_servers\.anvil_router\]/.test(txt), path: p }
    }
    return { target, installed: false, path: '' }
  })
}

export function uninstallTarget(target, { home = homedir() } = {}) {
  if (!SUPPORTED_TARGETS.includes(target)) {
    throw new Error(`Unsupported target "${target}". Supported: ${SUPPORTED_TARGETS.join(', ')}`)
  }
  if (target === 'antigravity') {
    const dir = join(home, '.gemini', 'config', 'plugins', 'anvil-router')
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    return { target, removed: true, path: dir }
  }
  if (target === 'cursor' || target === 'claude-code' || target === 'kiro') {
    const filePath =
      target === 'cursor'
        ? join(home, '.cursor', 'mcp.json')
        : target === 'claude-code'
          ? join(home, '.claude.json')
          : join(home, '.kiro', 'settings', 'mcp.json')
    if (existsSync(filePath)) {
      const current = readJsonOrDefault(filePath, {})
      if (current.mcpServers && current.mcpServers['anvil-router']) {
        delete current.mcpServers['anvil-router']
        writeFileSync(filePath, JSON.stringify(current, null, 2) + '\n', 'utf8')
      }
    }
    return { target, removed: true, path: filePath }
  }
  if (target === 'codex') {
    const filePath = join(home, '.codex', 'config.toml')
    if (existsSync(filePath)) {
      const existing = readFileSync(filePath, 'utf8')
      const next = existing.replace(/\n?\[mcp_servers\.anvil_router\][\s\S]*?(?=\n\[|$)/m, '').trimEnd()
      writeFileSync(filePath, next ? `${next}\n` : '', 'utf8')
    }
    return { target, removed: true, path: filePath }
  }
  return { target, removed: false, path: '' }
}
