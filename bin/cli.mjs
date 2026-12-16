#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkCommandExists, probeLocalServer } from '../src/backends.mjs'
import { ensureDataDir, getDataDir, getVersion, loadConfig, saveConfig } from '../src/config.mjs'
import { scanAndRedact } from '../src/dlp.mjs'
import { listCheckpoints, rewindCheckpoint } from '../src/git-safety.mjs'
import { HealthStore } from '../src/health.mjs'
import { discoverInstalledExtensions, toggleInstalledExtension } from '../src/ide-discovery.mjs'
import { installTargets, SUPPORTED_TARGETS } from '../src/installers.mjs'
import { addPlugin, listPlugins, PLUGIN_KINDS, removePlugin, setPluginEnabled, updatePlugin } from '../src/plugins.mjs'
import { importIdeMcpServers, LazyMcpPool, searchTools } from '../src/mcp-proxy.mjs'
import { trustRepoHooks } from '../src/policy.mjs'
import { fetchQuotaSnapshot, formatStatusLine, readCachedQuotaSnapshot } from '../src/quota.mjs'
import { crossReview, getEffectiveBackends, readLedgerSummary, runWithFailover } from '../src/router.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(HERE, '..')

function printHelp() {
  console.log(`Anvil Router v${getVersion()} — IDE-agnostic MCP Agent Router (Zero Dependencies)

Usage:
  anvil-router install <${SUPPORTED_TARGETS.join('|')}|all> [--apply]
      Preview (dry-run by default) or apply MCP/plugin installation.
  anvil-router doctor
      Check Node, Codex CLI, Claude CLI, Local LLM servers, DLP self-test, and health.
  anvil-router status [--oneline]
      Show active configuration, live quotas, backend health/probation, and ledger summary (--oneline prints <10ms cached capsule).
  anvil-router statusline
      Print a single-line live quota & status capsule (for CLI statusLine, tmux, or menu bar).
  anvil-router menubar [--stop]
      Launch (or stop) the native macOS Menu Bar circular quota & status widget.
  anvil-router enable | disable
      Enable or disable routing globally.
  anvil-router mode <read-only|write>
      Toggle default write mode for delegate_task (cross_review is always read-only).
  anvil-router dlp <redact|local-only|block>
      Set deterministic Secret Redaction (DLP) policy.
  anvil-router sandbox <auto|off|required>
      Set OS-kernel sandbox mode for CLI backends (macOS Seatbelt / Linux bwrap).
  anvil-router proxy <enable|disable|status|import <ide|all>|refresh|search <query>>
      Manage opt-in Lazy MCP Multiplexer & Progressive Tool Search.
  anvil-router plugin <list|add|edit|remove|enable|disable> [options]
      Manage plugins (MCP, Plugin, Skill, Backend): list, add, edit, remove, enable, disable.
  anvil-router ext <list|enable|disable|toggle> [uid] [--ide <name>] [--kind <plugin|mcp|skill>]
      Discover and toggle all installed plugins, skills, and MCPs across IDEs.
  anvil-router trust [cwd]
      Trust the current SHA-256 fingerprint of repo-local hook configs in ~/.anvil-router/trusted-hooks.json.
  anvil-router rewind [--cwd <dir>] [--id <checkpointId>] [--list]
      List or rewind shadow git checkpoints created before delegated writes.
  anvil-router reset-health [backend]
      Clear cooldown/down states for one or all backends.
  anvil-router test-dlp "<text>"
      Test DLP redaction against a sample string.
  anvil-router review [--author <vendor>] [--cwd <dir>] [--focus "<text>"]
      Run a read-only Cross-Model Review on git diff.
  anvil-router delegate [--tier <easy|medium|hard>] [--cwd <dir>] [--rehydrate] "<prompt>"
      Delegate a task directly from the terminal.
`)
}

async function cmdDoctor() {
  const cfg = loadConfig()
  const [codex, claude, local] = await Promise.all([
    checkCommandExists(cfg.backends.codex.command || 'codex'),
    checkCommandExists(cfg.backends.claude.command || 'claude'),
    probeLocalServer(cfg.backends.local),
  ])
  const effectiveBackends = getEffectiveBackends(cfg)
  const dlpCheck = scanAndRedact('OPENAI_API_KEY=sk-proj-1234567890abcdefghij123456', 'redact')
  const health = new HealthStore().snapshot(Object.keys(effectiveBackends))

  console.log('=== Anvil Router Doctor ===')
  console.log(`Node.js     : ${process.version} (OK)`)
  console.log(`Data dir    : ${getDataDir()}`)
  console.log(`DLP Policy  : ${cfg.dlpMode} | Write Mode: ${cfg.writeMode ? 'WRITE' : 'READ-ONLY'}`)
  console.log(`DLP Test    : ${dlpCheck.redacted && !dlpCheck.text.includes('1234567890') ? 'PASS' : 'FAIL'}`)
  console.log(`Codex CLI   : ${codex.available ? `OK (${codex.path})` : 'NOT FOUND (npm i -g @openai/codex)'}`)
  console.log(`Claude CLI  : ${claude.available ? `OK (${claude.path})` : 'NOT FOUND'}`)
  console.log(`Local LLM   : ${local.available ? `OK (${local.baseUrl} -> ${local.model})` : 'OFFLINE (LM Studio :1234 / Ollama :11434 / vLLM :8000 / oMLX :8080)'}`)
  console.log('Health      :')
  for (const [id, h] of Object.entries(health)) {
    const downNote = h.downForSec > 0 ? ` (down ${h.downForSec}s)` : ''
    console.log(`  - ${id.padEnd(10)} ${h.state}${downNote} | ok=${h.successes} fail=${h.failures}`)
  }
}

function cmdInstall(args) {
  const apply = args.includes('--apply')
  const targets = args.filter((a) => !a.startsWith('--'))
  if (targets.length === 0) {
    console.error(`Specify target(s): ${SUPPORTED_TARGETS.join(', ')}, or all`)
    process.exit(1)
  }
  const results = installTargets(targets, { projectRoot: PROJECT_ROOT, dryRun: !apply })
  console.log(apply ? '=== Applied Installation ===' : '=== Dry-Run Preview (pass --apply to write) ===')
  for (const r of results) {
    console.log(`\n[${r.target}] ${r.applied ? 'INSTALLED' : 'DRY-RUN'} -> ${r.path}`)
    console.log(r.preview)
  }
}

function parsePluginFlags(args) {
  const out = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--name' && args[i + 1] !== undefined) out.name = args[++i]
    else if (a === '--kind' && args[i + 1] !== undefined) out.kind = args[++i]
    else if (a === '--description' && args[i + 1] !== undefined) out.description = args[++i]
    else if (a === '--repo-url' && args[i + 1] !== undefined) out.repoUrl = args[++i]
    else if (a === '--command' && args[i + 1] !== undefined) out.command = args[++i]
    else if (a === '--args' && args[i + 1] !== undefined) out.args = args[++i]
    else if (a === '--base-url' && args[i + 1] !== undefined) out.baseUrl = args[++i]
    else if (a === '--api-key-env' && args[i + 1] !== undefined) out.apiKeyEnv = args[++i]
    else if (a === '--vendor' && args[i + 1] !== undefined) out.vendor = args[++i]
    else if (a === '--transport' && args[i + 1] !== undefined) out.transport = args[++i]
    else if (a === '--model' && args[i + 1] !== undefined) out.model = args[++i]
    else if (a === '--instructions' && args[i + 1] !== undefined) out.instructions = args[++i]
    else if (a === '--enabled') out.enabled = true
    else if (a === '--disabled') out.enabled = false
  }
  return out
}

function cmdPlugin(args) {
  const [sub, ...rest] = args
  if (!sub || sub === 'list' || sub === 'ls') {
    const list = listPlugins()
    if (rest.includes('--json')) {
      console.log(JSON.stringify(list, null, 2))
      return
    }
    if (list.length === 0) {
      console.log('No plugins configured.')
      return
    }
    console.log('=== Anvil Router Plugins ===')
    for (const p of list) {
      const state = p.enabled ? 'ON ' : 'OFF'
      console.log(`- [${state}] ${p.id} (${p.kind}) — ${p.name}${p.description ? `: ${p.description.slice(0, 80)}` : ''}`)
    }
    return
  }

  if (sub === 'add') {
    const id = rest[0]
    if (!id || id.startsWith('--')) {
      console.error(`Usage: anvil-router plugin add <id> --name "<name>" --kind <${PLUGIN_KINDS.join('|')}> [options]`)
      process.exit(1)
    }
    const flags = parsePluginFlags(rest.slice(1))
    const created = addPlugin({ id, ...flags })
    console.log(`Added plugin "${created.id}" (${created.kind}, enabled=${created.enabled})`)
    return
  }

  if (sub === 'edit' || sub === 'update') {
    const id = rest[0]
    if (!id || id.startsWith('--')) {
      console.error('Usage: anvil-router plugin edit <id> [--name ...] [--kind ...] [--description ...] [options]')
      process.exit(1)
    }
    const flags = parsePluginFlags(rest.slice(1))
    const updated = updatePlugin(id, flags)
    console.log(`Updated plugin "${updated.id}" (${updated.kind}, enabled=${updated.enabled})`)
    return
  }

  if (sub === 'remove' || sub === 'delete' || sub === 'rm') {
    const id = rest[0]
    if (!id) {
      console.error('Usage: anvil-router plugin remove <id>')
      process.exit(1)
    }
    const removed = removePlugin(id)
    console.log(`Removed plugin "${removed.id}"`)
    return
  }

  if (sub === 'enable' || sub === 'disable') {
    const id = rest[0]
    if (!id) {
      console.error(`Usage: anvil-router plugin ${sub} <id>`)
      process.exit(1)
    }
    const updated = setPluginEnabled(id, sub === 'enable')
    console.log(`Plugin "${updated.id}" enabled=${updated.enabled}`)
    return
  }

  console.error(`Unknown plugin subcommand: ${sub}. Use: list, add, edit, remove, enable, disable`)
  process.exit(1)
}

function cmdExt(args) {
  const [sub, ...rest] = args
  if (!sub || sub === 'list' || sub === 'ls') {
    let ideFilter = ''
    let kindFilter = ''
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--ide' && rest[i + 1]) ideFilter = rest[++i]
      else if (rest[i] === '--kind' && rest[i + 1]) kindFilter = rest[++i]
    }
    const items = discoverInstalledExtensions().filter(
      (x) => (!ideFilter || x.ide === ideFilter) && (!kindFilter || x.kind === kindFilter),
    )
    if (rest.includes('--json')) {
      console.log(JSON.stringify(items, null, 2))
      return
    }
    if (items.length === 0) {
      console.log('No installed IDE extensions found.')
      return
    }
    console.log(`=== Installed IDE Extensions (${items.length}) ===`)
    for (const x of items) {
      const st = x.enabled ? 'ON ' : 'OFF'
      console.log(`- [${st}] [${x.ide}] (${x.kind}) ${x.name} — uid=${x.uid}`)
    }
    return
  }

  if (sub === 'enable' || sub === 'disable' || sub === 'toggle') {
    const uid = rest[0]
    if (!uid) {
      console.error(`Usage: anvil-router ext ${sub} <uid>`)
      process.exit(1)
    }
    const opts = sub === 'toggle' ? {} : { enabled: sub === 'enable' }
    const updated = toggleInstalledExtension(uid, opts)
    console.log(`[${updated.ide}] ${updated.name} enabled=${updated.enabled}`)
    return
  }

  console.error(`Unknown ext subcommand: ${sub}. Use: list, enable, disable, toggle`)
  process.exit(1)
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  if (!cmd || cmd === '-h' || cmd === '--help') {
    printHelp()
    return
  }

  if (cmd === 'install') return cmdInstall(rest)
  if (cmd === 'doctor') return cmdDoctor()
  if (cmd === 'plugin' || cmd === 'plugins') return cmdPlugin(rest)
  if (cmd === 'ext' || cmd === 'extensions') return cmdExt(rest)

  if (cmd === 'status') {
    const cfg = loadConfig()
    const effectiveBackends = getEffectiveBackends(cfg)
    const health = new HealthStore().snapshot(Object.keys(effectiveBackends))
    if (rest.includes('--oneline')) {
      const cached = readCachedQuotaSnapshot() || { codex: null, antigravity: null, local: null }
      console.log(formatStatusLine({ config: cfg, quota: cached, health }))
      return
    }
    const quota = await fetchQuotaSnapshot(cfg.backends.local || {}, { force: true })
    const ledger = readLedgerSummary()
    console.log(JSON.stringify({ version: getVersion(), dataDir: getDataDir(), statusLine: formatStatusLine({ config: cfg, quota, health }), config: cfg, backends: effectiveBackends, quota, health, ledger }, null, 2))
    return
  }

  if (cmd === 'statusline') {
    const cfg = loadConfig()
    const effectiveBackends = getEffectiveBackends(cfg)
    const health = new HealthStore().snapshot(Object.keys(effectiveBackends))
    const cached = readCachedQuotaSnapshot()
    const quota = cached && Date.now() - cached.fetchedAt < 25_000
      ? cached
      : await fetchQuotaSnapshot(cfg.backends.local || {})
    console.log(formatStatusLine({ config: cfg, quota, health }))
    return
  }

  if (cmd === 'menubar') {
    if (process.platform !== 'darwin') {
      console.error('Native Menu Bar widget is currently supported on macOS only.')
      process.exit(1)
    }
    const dataDir = ensureDataDir()
    const pidPath = join(dataDir, 'menubar.pid')
    const binPath = join(dataDir, 'AnvilMenuBar')
    const srcPath = join(PROJECT_ROOT, 'menubar', 'AnvilMenuBar.swift')

    const stopExisting = () => {
      if (!existsSync(pidPath)) return false
      try {
        const pid = Number(readFileSync(pidPath, 'utf8').trim())
        if (pid > 1) process.kill(pid, 'SIGTERM')
      } catch {}
      try { unlinkSync(pidPath) } catch {}
      return true
    }

    if (rest.includes('--stop')) {
      const stopped = stopExisting()
      console.log(stopped ? 'Stopped Anvil Router Menu Bar widget.' : 'Menu Bar widget was not running.')
      return
    }

    stopExisting()
    const needsBuild = !existsSync(binPath) || statSync(srcPath).mtimeMs > statSync(binPath).mtimeMs
    if (needsBuild) {
      console.log('Compiling native macOS Menu Bar widget...')
      execFileSync('swiftc', ['-O', '-framework', 'Cocoa', srcPath, '-o', binPath], { stdio: 'inherit' })
    }

    const child = spawn(binPath, ['--cli', join(PROJECT_ROOT, 'bin', 'cli.mjs'), '--node', process.execPath], {
      detached: true,
      stdio: 'ignore',
    })
    child.unref()
    writeFileSync(pidPath, String(child.pid) + '\n', 'utf8')
    console.log(`Anvil Router Menu Bar widget started (pid=${child.pid}). Look for the circular quota ring in your top macOS Menu Bar.`)
    return
  }

  if (cmd === 'enable' || cmd === 'disable') {
    const next = saveConfig({ enabled: cmd === 'enable' })
    console.log(`Router enabled=${next.enabled}`)
    return
  }

  if (cmd === 'mode') {
    const val = rest[0]
    if (val !== 'read-only' && val !== 'write') {
      console.error('Usage: anvil-router mode <read-only|write>')
      process.exit(1)
    }
    const next = saveConfig({ writeMode: val === 'write' })
    console.log(`Write mode=${next.writeMode ? 'WRITE' : 'READ-ONLY'}`)
    return
  }

  if (cmd === 'dlp') {
    const val = rest[0]
    if (!['redact', 'local-only', 'block'].includes(val)) {
      console.error('Usage: anvil-router dlp <redact|local-only|block>')
      process.exit(1)
    }
    const next = saveConfig({ dlpMode: val })
    console.log(`DLP policy=${next.dlpMode}`)
    return
  }

  if (cmd === 'sandbox') {
    const val = rest[0]
    if (!['auto', 'off', 'required'].includes(val)) {
      console.error('Usage: anvil-router sandbox <auto|off|required>')
      process.exit(1)
    }
    const next = saveConfig({ sandbox: val })
    console.log(`OS sandbox=${next.sandbox}`)
    return
  }

  if (cmd === 'proxy') {
    const [sub, ...subRest] = rest
    if (sub === 'enable' || sub === 'disable') {
      const next = saveConfig({ mcpProxy: { enabled: sub === 'enable' } })
      console.log(`Lazy MCP Proxy enabled=${next.mcpProxy.enabled}`)
      return
    }
    if (!sub || sub === 'status') {
      const cfg = loadConfig()
      const servers = cfg.mcpProxy?.servers || {}
      console.log(JSON.stringify({ enabled: Boolean(cfg.mcpProxy?.enabled), idleTtlMs: cfg.mcpProxy?.idleTtlMs ?? 300000, serverCount: Object.keys(servers).length, servers }, null, 2))
      return
    }
    if (sub === 'import') {
      const target = subRest[0] || 'all'
      const res = importIdeMcpServers(target)
      console.log(JSON.stringify(res, null, 2))
      return
    }
    if (sub === 'refresh') {
      const cfg = loadConfig()
      const servers = cfg.mcpProxy?.servers || {}
      const pool = new LazyMcpPool({ idleTtlMs: 5000 })
      const results = []
      try {
        for (const [id, sCfg] of Object.entries(servers)) {
          if (sCfg?.enabled === false) continue
          try {
            const refreshed = await pool.refreshServerManifest(id, sCfg)
            results.push({ serverId: id, ok: true, toolCount: refreshed.tools.length })
          } catch (err) {
            results.push({ serverId: id, ok: false, error: err instanceof Error ? err.message : String(err) })
          }
        }
      } finally {
        pool.dispose()
      }
      console.log(JSON.stringify(results, null, 2))
      return
    }
    if (sub === 'search') {
      const query = subRest.join(' ')
      console.log(JSON.stringify(searchTools(query), null, 2))
      return
    }
    console.error('Usage: anvil-router proxy <enable|disable|status|import <ide|all>|refresh|search <query>>')
    process.exit(1)
  }

  if (cmd === 'trust') {
    const targetCwd = rest[0] || process.cwd()
    const res = trustRepoHooks(targetCwd)
    console.log(JSON.stringify(res, null, 2))
    return
  }

  if (cmd === 'rewind') {
    let cwd = process.cwd()
    let checkpointId = ''
    let listOnly = false
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--cwd' && rest[i + 1]) cwd = rest[++i]
      else if (rest[i] === '--id' && rest[i + 1]) checkpointId = rest[++i]
      else if (rest[i] === '--list') listOnly = true
    }
    if (listOnly) {
      console.log(JSON.stringify(listCheckpoints(cwd), null, 2))
      return
    }
    const res = await rewindCheckpoint(cwd, { checkpointId })
    if (!res.ok) {
      console.error(res.error || 'Rewind failed')
      process.exit(1)
    }
    console.log(`Rewound to checkpoint ${res.id} (${res.kind}: ${res.ref.slice(0, 8)})`)
    return
  }

  if (cmd === 'reset-health') {
    new HealthStore().reset(rest[0] || null)
    console.log(rest[0] ? `Reset health for ${rest[0]}` : 'Reset health for all backends')
    return
  }

  if (cmd === 'test-dlp') {
    const cfg = loadConfig()
    const sample = rest.join(' ')
    const out = scanAndRedact(sample, cfg.dlpMode)
    console.log(JSON.stringify(out, null, 2))
    return
  }

  if (cmd === 'review') {
    let authorVendor = 'google'
    let cwd = process.cwd()
    let focus = ''
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--author' && rest[i + 1]) authorVendor = rest[++i]
      else if (rest[i] === '--cwd' && rest[i + 1]) cwd = rest[++i]
      else if (rest[i] === '--focus' && rest[i + 1]) focus = rest[++i]
    }
    const res = await crossReview({ authorVendor, cwd, focus })
    if (!res.ok) {
      console.error(res.error)
      process.exit(1)
    }
    console.log(res.output)
    console.error(`\n[reviewed by ${res.backend} (${res.vendor}) in ${res.ms}ms]`)
    return
  }

  if (cmd === 'delegate') {
    let tier = 'medium'
    let cwd = process.cwd()
    let rehydrate = false
    const promptParts = []
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--tier' && rest[i + 1]) tier = rest[++i]
      else if (rest[i] === '--cwd' && rest[i + 1]) cwd = rest[++i]
      else if (rest[i] === '--rehydrate') rehydrate = true
      else promptParts.push(rest[i])
    }
    const res = await runWithFailover({ tier, cwd, rehydrate, prompt: promptParts.join(' ') })
    if (!res.ok) {
      console.error(res.error)
      process.exit(1)
    }
    console.log(res.output)
    console.error(`\n[executed by ${res.backend} (${res.vendor})${res.cached ? ' · cached' : ''} in ${res.ms}ms]`)
    return
  }

  console.error(`Unknown command: ${cmd}`)
  printHelp()
  process.exit(1)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
