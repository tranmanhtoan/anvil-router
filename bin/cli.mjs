#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkCommandExists, probeLocalServer } from '../src/backends.mjs'
import { ensureDataDir, getDataDir, loadConfig, saveConfig } from '../src/config.mjs'
import { scanAndRedact } from '../src/dlp.mjs'
import { HealthStore } from '../src/health.mjs'
import { installTargets, SUPPORTED_TARGETS } from '../src/installers.mjs'
import { fetchQuotaSnapshot, formatStatusLine } from '../src/quota.mjs'
import { crossReview, readLedgerSummary, runWithFailover } from '../src/router.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(HERE, '..')

function printHelp() {
  console.log(`Anvil Router v0.1.0 — IDE-agnostic MCP Agent Router (Zero Dependencies)

Usage:
  anvil-router install <${SUPPORTED_TARGETS.join('|')}|all> [--apply]
      Preview (dry-run by default) or apply MCP/plugin installation.
  anvil-router doctor
      Check Node, Codex CLI, Claude CLI, Local LLM servers, DLP self-test, and health.
  anvil-router status
      Show active configuration, live quotas, backend health/probation, and ledger summary.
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
  anvil-router reset-health [backend]
      Clear cooldown/down states for one or all backends.
  anvil-router test-dlp "<text>"
      Test DLP redaction against a sample string.
  anvil-router review [--author <vendor>] [--cwd <dir>] [--focus "<text>"]
      Run a read-only Cross-Model Review on git diff.
  anvil-router delegate [--tier <easy|medium|hard>] [--cwd <dir>] "<prompt>"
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
  const dlpCheck = scanAndRedact('OPENAI_API_KEY=sk-proj-1234567890abcdefghij123456', 'redact')
  const health = new HealthStore().snapshot(Object.keys(cfg.backends))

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

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  if (!cmd || cmd === '-h' || cmd === '--help') {
    printHelp()
    return
  }

  if (cmd === 'install') return cmdInstall(rest)
  if (cmd === 'doctor') return cmdDoctor()

  if (cmd === 'status') {
    const cfg = loadConfig()
    const health = new HealthStore().snapshot(Object.keys(cfg.backends))
    const quota = await fetchQuotaSnapshot(cfg.backends.local || {}, { force: true })
    const ledger = readLedgerSummary()
    console.log(JSON.stringify({ dataDir: getDataDir(), statusLine: formatStatusLine({ config: cfg, quota, health }), config: cfg, quota, health, ledger }, null, 2))
    return
  }

  if (cmd === 'statusline') {
    const cfg = loadConfig()
    const health = new HealthStore().snapshot(Object.keys(cfg.backends))
    const quota = await fetchQuotaSnapshot(cfg.backends.local || {})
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
    const promptParts = []
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--tier' && rest[i + 1]) tier = rest[++i]
      else if (rest[i] === '--cwd' && rest[i + 1]) cwd = rest[++i]
      else promptParts.push(rest[i])
    }
    const res = await runWithFailover({ tier, cwd, prompt: promptParts.join(' ') })
    if (!res.ok) {
      console.error(res.error)
      process.exit(1)
    }
    console.log(res.output)
    console.error(`\n[executed by ${res.backend} (${res.vendor}) in ${res.ms}ms]`)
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
