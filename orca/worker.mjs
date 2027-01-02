// Orca Plugin v2 trusted-worker entry for Anvil Router.
// Connects Anvil Router's deterministic DLP firewall, repo policy guardrails,
// cross-model code review, shadow checkpoints, and MCP status directly to Orca.
import { applyControl, inventory, backupConfig } from '../src/panel-controls.mjs'
import { join } from 'node:path'
import { shellTouchesDataDir, touchesDataDir } from '../src/config-guard.mjs'
import { atomicWriteFileSync, getDataDir, getVersion, loadConfig, saveConfig } from '../src/config.mjs'
import { scanAndRedact, scanInboundOutput } from '../src/dlp.mjs'
import { listCheckpoints, rewindCheckpoint } from '../src/git-safety.mjs'
import { HealthStore } from '../src/health.mjs'
import { evaluateCommandPolicy, evaluatePathPolicy, inspectRepoHooks, loadRepoPolicy, trustRepoHooks } from '../src/policy.mjs'
import { computeBackendAvailability, createQuotaAlertEvaluator, describeBackendState, fetchQuotaSnapshot, formatStatusLine, getInstantQuotaSnapshot, reconcileDetectedBackends } from '../src/quota.mjs'
import { crossReview, getEffectiveBackends, readLedgerSummary } from '../src/router.mjs'

export { shellTouchesDataDir, touchesDataDir }

const ALERTS_STORAGE_KEY = 'anvil.securityAlerts'
const MAX_ALERTS = 30
const NOTIFY_COOLDOWN_MS = 15_000

const FILE_WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'delete_file',
  'create_file',
  'patch_file',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
])

const SHELL_TOOLS = new Set([
  'run_command',
  'execute_command',
  'run_shell_command',
  'bash',
  'Bash',
  'powershell',
  'terminal',
])

function extractCandidatePath(input) {
  if (!input || typeof input !== 'object') return ''
  return String(
    input.Path ||
      input.path ||
      input.TargetFile ||
      input.file_path ||
      input.filePath ||
      '',
  )
}

function extractShellCommand(input) {
  if (!input || typeof input !== 'object') return ''
  return String(input.CommandLine || input.command || input.cmd || '')
}

function serializeBounded(value, maxChars = 100_000) {
  if (value == null) return ''
  if (typeof value === 'string') return value.slice(0, maxChars)
  try {
    return JSON.stringify(value).slice(0, maxChars)
  } catch {
    return ''
  }
}

export function evaluateToolBeforeEvent(event, { dataDir = getDataDir(), workspacePath = '', config = null } = {}) {
  const cfg = config || loadConfig(dataDir)
  if (!cfg.enabled) return { action: 'pass' }

  const toolName = String(event?.tool || '')
  const input = event?.input && typeof event.input === 'object' ? event.input : {}
  const repoPolicyEnabled = cfg.features?.repoPolicy !== false

  if (FILE_WRITE_TOOLS.has(toolName)) {
    const candidatePath = extractCandidatePath(input)
    if (touchesDataDir(candidatePath, dataDir, workspacePath)) {
      return {
        action: 'deny',
        reason: 'Blocked by Anvil Router: modifying ~/.anvil-router/ configuration is restricted to the user.',
        kind: 'config_guard',
      }
    }
    if (repoPolicyEnabled && workspacePath && candidatePath) {
      const policy = loadRepoPolicy(workspacePath)
      if (policy.exists) {
        const res = evaluatePathPolicy(policy, candidatePath, workspacePath)
        if (res.denied) {
          return { action: 'deny', reason: res.reason, kind: 'repo_policy' }
        }
      }
    }
  }

  if (SHELL_TOOLS.has(toolName)) {
    const cmd = extractShellCommand(input)
    if (shellTouchesDataDir(cmd, dataDir)) {
      return {
        action: 'deny',
        reason: 'Blocked by Anvil Router: mutating ~/.anvil-router/ via shell commands is not allowed.',
        kind: 'config_guard',
      }
    }
    if (repoPolicyEnabled && workspacePath && cmd) {
      const policy = loadRepoPolicy(workspacePath)
      if (policy.exists) {
        const res = evaluateCommandPolicy(policy, cmd)
        if (res.denied) {
          return { action: 'deny', reason: res.reason, kind: 'repo_policy' }
        }
      }
    }
  }

  return { action: 'pass' }
}

export function evaluatePromptBeforeEvent(event, { dataDir = getDataDir(), config = null } = {}) {
  const cfg = config || loadConfig(dataDir)
  if (!cfg.enabled) return { action: 'pass' }

  const prompt = typeof event?.prompt === 'string' ? event.prompt : ''
  if (!prompt) return { action: 'pass' }

  const dlpMode = cfg.dlpMode || 'redact'
  const scan = scanAndRedact(prompt, dlpMode)

  if (scan.action === 'block') {
    const types = [...new Set(scan.findings.map((f) => f.type))]
    return {
      action: 'deny',
      reason: `Blocked by Anvil Router DLP (block mode): detected ${scan.secretCount} secret(s) (${types.join(', ')}).`,
      secretCount: scan.secretCount,
      secretTypes: types,
    }
  }

  if (scan.secretCount > 0 && (scan.action === 'redact' || scan.action === 'local-only')) {
    const types = [...new Set(scan.findings.map((f) => f.type))]
    if (typeof scan.text !== 'string' || !scan.text || scan.text === prompt) {
      return {
        action: 'deny',
        reason: `Blocked by Anvil Router DLP: detected ${scan.secretCount} secret(s) (${types.join(', ')}) and could not verify redaction.`,
        secretCount: scan.secretCount,
        secretTypes: types,
      }
    }
    return {
      action: 'rewrite',
      prompt: scan.text,
      secretCount: scan.secretCount,
      secretTypes: types,
    }
  }

  return { action: 'pass' }
}

export function evaluateToolAfterEvent(event, { dataDir = getDataDir(), config = null } = {}) {
  const cfg = config || loadConfig(dataDir)
  if (!cfg.enabled) return null

  const text = serializeBounded(event?.output)
  if (!text) return null

  const scan = scanInboundOutput(text)
  if (scan.secretCount === 0 && scan.injectionWarnings.length === 0) return null

  return {
    secretCount: scan.secretCount,
    secretTypes: [...new Set(scan.findings.map((f) => f.type))],
    injectionWarnings: scan.injectionWarnings,
  }
}

export function buildWorkerSnapshot({
  dataDir = getDataDir(),
  workspace = null,
  alerts = [],
  quota = null,
} = {}) {
  const rawConfig = loadConfig(dataDir)
  const effectiveBackends = getEffectiveBackends(rawConfig)
  const instant = quota ? { snapshot: quota, stale: false } : getInstantQuotaSnapshot(dataDir)
  const quotaSnap = instant.snapshot || null
  const availability = computeBackendAvailability({
    config: rawConfig,
    quota: quotaSnap,
    backends: effectiveBackends,
  })
  const reconciled = reconcileDetectedBackends(rawConfig, availability, effectiveBackends)
  const mergedBackends = { ...(rawConfig.backends || {}) }
  if (reconciled.changed && reconciled.nextBuiltInBackends) {
    for (const [id, patch] of Object.entries(reconciled.nextBuiltInBackends)) {
      if (mergedBackends[id]) mergedBackends[id] = { ...mergedBackends[id], ...patch }
    }
  }
  const config = reconciled.changed
    ? { ...rawConfig, backends: mergedBackends, routingOrder: reconciled.nextRoutingOrder }
    : rawConfig
  const health = new HealthStore(dataDir)
  const ledger = readLedgerSummary(dataDir, 200)

  const order = Array.isArray(config.routingOrder) ? config.routingOrder : Object.keys(effectiveBackends)
  const seen = new Set()
  const orderedIds = [...order, ...Object.keys(effectiveBackends)].filter((id) => {
    if (!effectiveBackends[id] || seen.has(id)) return false
    seen.add(id)
    return true
  })

  const backends = orderedIds.map((id) => {
    const bCfg = config.backends?.[id] || effectiveBackends[id]
    const h = health.getState(id)
    const avail = availability[id] || { available: false, reason: 'unknown' }
    const stats = ledger.byBackend?.[id] || {
      calls: 0,
      ok: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
      todayCalls: 0,
      todayTokens: 0,
      todayCostUsd: 0,
    }
    const balance = quotaSnap?.balances?.[id] || null
    const friendly = describeBackendState({
      id,
      kind: bCfg.kind || 'cli',
      enabled: bCfg.enabled !== false,
      available: Boolean(avail.available),
      healthState: h.state || 'healthy',
      lastFailureClass: h.lastFailureClass || null,
      downUntil: Number(h.downUntil) || 0,
      balance,
      envName: avail.envName || bCfg.apiKeyEnv || '',
    })
    return {
      id,
      vendor: bCfg.vendor || 'custom',
      kind: bCfg.kind || 'cli',
      enabled: bCfg.enabled !== false,
      available: Boolean(avail.available),
      availabilityReason: String(avail.reason || ''),
      healthState: h.state || 'healthy',
      statusLabel: friendly.statusLabel,
      statusTone: friendly.tone,
      resting: friendly.resting,
      fixHint: friendly.hint,
      fixAction: friendly.action,
      balance,
      successes: Number(h.successes) || 0,
      failures: Number(h.failures) || 0,
      lastFailureClass: h.lastFailureClass || null,
      downUntil: Number(h.downUntil) || 0,
      calls: Number(stats.calls) || 0,
      okCalls: Number(stats.ok) || 0,
      inputTokens: Number(stats.inputTokens) || 0,
      outputTokens: Number(stats.outputTokens) || 0,
      estimatedCostUsd: Number(stats.estimatedCostUsd) || 0,
      todayCalls: Number(stats.todayCalls) || 0,
      todayTokens: Number(stats.todayTokens) || 0,
      todayCostUsd: Number(stats.todayCostUsd) || 0,
    }
  })

  const wsPath = workspace?.path || ''
  const checkpoints = wsPath ? listCheckpoints(wsPath, dataDir).slice(0, 15) : []
  const repoPolicy = wsPath ? loadRepoPolicy(wsPath) : { exists: false, denyPaths: [], localOnlyPaths: [], denyCommands: [] }
  let repoHooks = { hasHooks: false, trusted: true, changed: false, files: [] }
  if (wsPath) {
    try {
      repoHooks = inspectRepoHooks(wsPath, dataDir)
    } catch {
      // non-fatal
    }
  }

  return {
    version: getVersion(),
    dataDir,
    config: {
      enabled: config.enabled !== false,
      dlpMode: config.dlpMode || 'redact',
      priorityMode: Boolean(config.priorityMode),
      writeMode: Boolean(config.writeMode),
      allowLocalToCloudFailover: Boolean(config.allowLocalToCloudFailover),
      reserveGuard: config.reserveGuard !== false,
      reservePercent: Number(config.reservePercent) || 20,
      controls: {
        autoRouting: config.autoRouting?.enabled !== false,
        cache: config.cache?.enabled !== false,
        mcpProxy: Boolean(config.mcpProxy?.enabled),
        autoRefresh: Boolean(config.features?.autoRefresh),
        ideDiscovery: Boolean(config.features?.ideDiscovery),
        liveQuota: config.features?.liveQuota !== false,
        localProbe: Boolean(config.features?.localProbe),
      },
      sandbox: config.sandbox || 'auto',
      features: {
        liveQuota: config.features?.liveQuota !== false,
        localProbe: Boolean(config.features?.localProbe),
        gitSafety: config.features?.gitSafety !== false,
        repoPolicy: config.features?.repoPolicy !== false,
      },
    },
    statusLine: formatStatusLine({ config, quota: quotaSnap, health }),
    workspace: workspace
      ? {
          id: workspace.id || null,
          name: workspace.name || '',
          branch: workspace.branch || '',
          path: workspace.path || '',
        }
      : null,
    backends,
    quota: quotaSnap
      ? {
          fetchedAt: quotaSnap.fetchedAt || null,
          codex: quotaSnap.codex || null,
          antigravity: quotaSnap.antigravity || null,
          local: quotaSnap.local || null,
          balances: quotaSnap.balances || {},
        }
      : null,
    ledger: {
      totalCalls: ledger.totalCalls,
      okCalls: ledger.okCalls,
      dlpRedactions: ledger.dlpRedactions,
      dlpBlocks: ledger.dlpBlocks,
      crossReviews: ledger.crossReviews,
      cacheHits: ledger.cacheHits,
      totalInputTokens: ledger.totalInputTokens,
      totalOutputTokens: ledger.totalOutputTokens,
      estimatedCostUsd: ledger.estimatedCostUsd,
      estimatedSavedCalls: ledger.estimatedSavedCalls,
      today: ledger.today || {
        calls: 0,
        okCalls: 0,
        cacheHits: 0,
        crossReviews: 0,
        dlpRedactions: 0,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: 0,
        estimatedSavedCalls: 0,
      },
      recent: (ledger.recent || []).slice(0, 15).map((r) => ({
        ts: r.ts || '',
        kind: r.kind || 'delegate',
        task: String(r.task || '').slice(0, 120),
        backend: r.backend || '',
        vendor: r.vendor || '',
        ok: Boolean(r.ok),
        cached: Boolean(r.cachedHit || r.cached),
        secretCount: Number(r.secretCount) || 0,
        dlpAction: r.dlpAction || '',
        durationMs: Number(r.durationMs) || 0,
      })),
    },
    checkpoints,
    alerts: alerts.slice(0, MAX_ALERTS),
    repoPolicy: {
      exists: Boolean(repoPolicy.exists),
      denyPaths: repoPolicy.denyPaths || [],
      localOnlyPaths: repoPolicy.localOnlyPaths || [],
      denyCommands: repoPolicy.denyCommands || [],
    },
    repoHooks: {
      hasHooks: Boolean(repoHooks.hasHooks),
      trusted: Boolean(repoHooks.trusted),
      changed: Boolean(repoHooks.changed),
      files: repoHooks.files || [],
    },
  }
}

export default async function activate(orca) {
  const dataDir = getDataDir()
  const workspaceById = new Map()
  let focusedWorkspace = null
  let alerts = []
  let lastNotifyAt = 0
  let syncingSettings = false
  const quotaAlerts = createQuotaAlertEvaluator({
    lowQuotaPercent: loadConfig(dataDir).reservePercent || 20,
    lowBalanceUsd: 2,
  })

  async function loadAlerts() {
    try {
      const stored = await orca.storage.get(ALERTS_STORAGE_KEY)
      if (Array.isArray(stored)) {
        alerts = stored.slice(0, MAX_ALERTS)
      }
    } catch {
      alerts = []
    }
  }

  async function recordAlert(entry) {
    const item = {
      id: `al-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      ts: new Date().toISOString(),
      ...entry,
    }
    alerts = [item, ...alerts].slice(0, MAX_ALERTS)
    try {
      await orca.storage.set(ALERTS_STORAGE_KEY, alerts)
    } catch {
      // non-fatal
    }
    orca.panels.post('anvil.changed', {})
    void updateStatusBar()

    const now = Date.now()
    if (now - lastNotifyAt >= NOTIFY_COOLDOWN_MS) {
      lastNotifyAt = now
      try {
        await orca.host.call('notifications.show', {
          title: 'Anvil Router Security Alert',
          body: item.message,
        })
      } catch {
        // notifications capability might be denied
      }
    }
  }

  async function refreshWorkspaces() {
    try {
      const [ctx, listRes] = await Promise.all([
        orca.host.call('workspace.readContext').catch(() => null),
        orca.host.call('workspace.list').catch(() => ({ workspaces: [] })),
      ])
      workspaceById.clear()
      const list = Array.isArray(listRes?.workspaces) ? listRes.workspaces : []
      for (const ws of list) {
        if (ws?.id && ws?.path && (!ws.hostId || ws.hostId === 'local')) {
          workspaceById.set(ws.id, {
            id: ws.id,
            name: ws.name || ws.project || '',
            branch: ws.branch || '',
            path: ws.path,
          })
        }
      }
      if (ctx?.workspaceId && workspaceById.has(ctx.workspaceId)) {
        focusedWorkspace = workspaceById.get(ctx.workspaceId)
      } else if (ctx?.displayName) {
        const matched = [...workspaceById.values()].find(
          (w) => w.name === ctx.displayName || (ctx.branch && w.branch === ctx.branch),
        )
        focusedWorkspace = matched || [...workspaceById.values()][0] || null
      } else {
        focusedWorkspace = [...workspaceById.values()][0] || null
      }
    } catch {
      // workspace:read might be unavailable
    }
  }

  function resolveWorkspacePath(workspaceId) {
    if (workspaceId && workspaceById.has(workspaceId)) {
      return workspaceById.get(workspaceId).path
    }
    return focusedWorkspace?.path || ''
  }

  async function updateStatusBar() {
    try {
      const snap = buildWorkerSnapshot({ dataDir, workspace: focusedWorkspace, alerts })
      const enabledCount = snap.backends.filter((b) => b.enabled && b.available && b.healthState !== 'down').length
      const restingCount = snap.backends.filter((b) => b.enabled && b.resting).length
      const totalCount = snap.backends.length
      const agPools = snap.quota?.antigravity?.available && Array.isArray(snap.quota.antigravity.pools)
        ? snap.quota.antigravity.pools
        : []
      const agMin = agPools.length > 0 ? Math.min(...agPools.map((p) => Number(p.remaining) || 0)) : null
      const codexPct = snap.quota?.codex?.available && snap.quota.codex.primary
        ? Number(snap.quota.codex.primary.remaining)
        : null
      const quotaTag = codexPct !== null
        ? `Codex ${codexPct}%`
        : agMin !== null
          ? `AG ${agMin}%`
          : `${enabledCount}/${totalCount}`

      let text = `Anvil: ${quotaTag} · ${snap.config.dlpMode}`
      let tone = 'neutral'
      if (!snap.config.enabled) {
        text = 'Anvil: paused'
        tone = 'neutral'
      } else if (alerts.length > 0) {
        text = `Anvil: ${alerts.length} alert${alerts.length === 1 ? '' : 's'}`
        tone = 'warning'
      } else if (snap.config.writeMode) {
        text = `Anvil: WR · ${quotaTag}`
        tone = 'warning'
      } else if (snap.config.dlpMode === 'local-only') {
        text = `Anvil: local-only · ${quotaTag}`
        tone = 'accent'
      } else if (enabledCount === 0 && restingCount > 0) {
        text = 'Anvil: resting'
        tone = 'warning'
      } else if (enabledCount > 0) {
        tone = (codexPct !== null && codexPct <= snap.config.reservePercent) || (agMin !== null && agMin <= snap.config.reservePercent)
          ? 'warning'
          : 'success'
      }
      await orca.host.call('statusBar.update', {
        id: 'anvil-status',
        text: text.slice(0, 64),
        tone,
        tooltip: `${snap.statusLine}${alerts.length ? ` | ${alerts.length} security alert(s)` : ''}`.slice(0, 256),
      })
    } catch {
      // statusBar.update may be unavailable in headless tests
    }
  }

  async function applyOrcaSettingToConfig(key, value) {
    const patch = {}
    if (key === 'enabled' && typeof value === 'boolean') patch.enabled = value
    else if (key === 'dlpMode' && ['redact', 'local-only', 'block'].includes(String(value))) patch.dlpMode = String(value)
    else if (key === 'priorityMode' && typeof value === 'boolean') patch.priorityMode = value
    else if (key === 'writeMode' && typeof value === 'boolean') patch.writeMode = value
    else if (key === 'allowLocalToCloudFailover' && typeof value === 'boolean') patch.allowLocalToCloudFailover = value
    else if (key === 'reserveGuard' && typeof value === 'boolean') patch.reserveGuard = value
    else if (key === 'reservePercent' && typeof value === 'number') patch.reservePercent = Math.max(0, Math.min(80, Math.round(value)))
    else if (key === 'repoPolicy' && typeof value === 'boolean') patch.features = { repoPolicy: value }
    else return

    backupConfig(join(dataDir, 'config.json'))
    saveConfig(patch, dataDir)
    orca.panels.post('anvil.changed', {})
    await updateStatusBar()
  }

  await Promise.all([loadAlerts(), refreshWorkspaces()])

  // Sync Orca Settings changes -> Anvil Router config
  orca.settings.onDidChange((change) => {
    if (syncingSettings) return
    void applyOrcaSettingToConfig(change.key, change.value)
  })

  // Track workspace focus changes
  orca.events.on('workspace.changed', async () => {
    await refreshWorkspaces()
    orca.panels.post('anvil.changed', {})
    await updateStatusBar()
  })

  // Hook 1: Pre-tool security & repo policy guard
  orca.hooks.on('agent.tool.before', (event, next) => {
    const wsPath = resolveWorkspacePath(event.workspaceId)
    const decision = evaluateToolBeforeEvent(event, { dataDir, workspacePath: wsPath })
    if (decision.action === 'deny') {
      orca.log(`[guard] denied ${event.tool}: ${decision.reason}`)
      void recordAlert({
        kind: decision.kind || 'policy_deny',
        agent: event.agent || 'agent',
        tool: event.tool || '',
        message: decision.reason,
      })
      return { deny: decision.reason }
    }
    return next()
  })

  // Hook 2: Post-tool inbound secret & prompt-injection scanner
  orca.hooks.on('agent.tool.after', (event) => {
    const finding = evaluateToolAfterEvent(event, { dataDir })
    if (!finding) return
    const parts = []
    if (finding.secretCount > 0) {
      parts.push(`${finding.secretCount} secret(s) (${finding.secretTypes.join(', ')})`)
    }
    if (finding.injectionWarnings.length > 0) {
      parts.push(`prompt-injection (${finding.injectionWarnings.join(', ')})`)
    }
    const message = `${event.tool || 'tool'} output flagged: ${parts.join(' + ')}`
    orca.log(`[dlp] ${message}`)
    void recordAlert({
      kind: finding.injectionWarnings.length > 0 ? 'prompt_injection' : 'inbound_secret',
      agent: event.agent || 'agent',
      tool: event.tool || '',
      secretCount: finding.secretCount,
      secretTypes: finding.secretTypes,
      injectionWarnings: finding.injectionWarnings,
      message,
    })
  })

  // Hook 3: Outbound prompt DLP filter
  orca.hooks.on('agent.prompt.before', (event, next) => {
    const decision = evaluatePromptBeforeEvent(event, { dataDir })
    if (decision.action === 'deny') {
      orca.log(`[dlp] blocked outbound prompt: ${decision.reason}`)
      void recordAlert({
        kind: 'outbound_block',
        agent: event.agent || 'agent',
        tool: 'prompt',
        secretCount: decision.secretCount,
        secretTypes: decision.secretTypes,
        message: decision.reason,
      })
      return { deny: decision.reason }
    }
    if (decision.action === 'rewrite') {
      orca.log(`[dlp] redacted ${decision.secretCount} secret(s) from outbound prompt`)
      void recordAlert({
        kind: 'outbound_redact',
        agent: event.agent || 'agent',
        tool: 'prompt',
        secretCount: decision.secretCount,
        secretTypes: decision.secretTypes,
        message: `Redacted ${decision.secretCount} secret(s) (${decision.secretTypes.join(', ')}) before dispatch.`,
      })
      return next({ ...event, prompt: decision.prompt })
    }
    return next()
  })

  // Commands
  orca.commands.register('anvil.status', async () => {
    await refreshWorkspaces()
    const snap = buildWorkerSnapshot({ dataDir, workspace: focusedWorkspace, alerts })
    const healthy = snap.backends.filter((b) => b.enabled && b.healthState !== 'down').map((b) => b.id)
    return `${snap.statusLine}\nHealthy backends: ${healthy.join(', ') || 'none'}\nLedger: ${snap.ledger.totalCalls} calls (${snap.ledger.crossReviews} cross-reviews, ${snap.ledger.dlpRedactions} DLP redactions)`
  })

  orca.commands.register('anvil.togglePriority', async () => {
    const cfg = loadConfig(dataDir)
    const nextVal = !cfg.priorityMode
    saveConfig({ priorityMode: nextVal }, dataDir)
    syncingSettings = true
    try {
      await orca.settings.set('priorityMode', nextVal)
    } catch {
      // non-fatal
    } finally {
      syncingSettings = false
    }
    orca.panels.post('anvil.changed', {})
    await updateStatusBar()
    return `Anvil Router Priority Mode is now ${nextVal ? 'ON' : 'OFF'}.`
  })

  orca.commands.register('anvil.toggleWriteMode', async () => {
    const cfg = loadConfig(dataDir)
    const nextVal = !cfg.writeMode
    saveConfig({ writeMode: nextVal }, dataDir)
    syncingSettings = true
    try {
      await orca.settings.set('writeMode', nextVal)
    } catch {
      // non-fatal
    } finally {
      syncingSettings = false
    }
    orca.panels.post('anvil.changed', {})
    await updateStatusBar()
    return `Anvil Router delegation mode is now ${nextVal ? 'WRITE (worktree/checkpoints active)' : 'READ-ONLY'}.`
  })

  orca.commands.register('anvil.cycleDlp', async () => {
    const order = ['redact', 'local-only', 'block']
    const cfg = loadConfig(dataDir)
    const idx = order.indexOf(cfg.dlpMode || 'redact')
    const nextMode = order[(idx + 1) % order.length]
    saveConfig({ dlpMode: nextMode }, dataDir)
    syncingSettings = true
    try {
      await orca.settings.set('dlpMode', nextMode)
    } catch {
      // non-fatal
    } finally {
      syncingSettings = false
    }
    orca.panels.post('anvil.changed', {})
    await updateStatusBar()
    return `Anvil Router DLP mode switched to: ${nextMode}.`
  })

  orca.commands.register('anvil.crossReview', async () => {
    await refreshWorkspaces()
    const cwd = focusedWorkspace?.path
    if (!cwd) {
      return 'No local workspace focused. Open a Git workspace first.'
    }
    const res = await crossReview({
      cwd,
      authorVendor: 'google',
      mode: 'single',
      tier: 'hard',
      allowedWorkspaces: [cwd],
      dataDir,
    })
    orca.panels.post('anvil.changed', {})
    if (!res.ok) {
      return `Cross-Model Review failed: ${res.error || 'unknown error'}`
    }
    return `Reviewed by ${res.backend} (${res.vendor}) in ${res.durationMs || 0}ms:\n\n${res.output}`
  })

  orca.commands.register('anvil.rewind', async () => {
    await refreshWorkspaces()
    const cwd = focusedWorkspace?.path
    if (!cwd) return 'No local workspace focused.'
    const res = await rewindCheckpoint(cwd, { dataDir })
    orca.panels.post('anvil.changed', {})
    return res.ok
      ? `Rewound ${cwd} to checkpoint ${res.id} (${res.kind}).`
      : `Rewind failed: ${res.error}`
  })

  // Panel RPC handlers
  orca.panels.handle('anvil.inventory', async () => inventory(dataDir))
  orca.panels.handle('anvil.control', async input => {
    applyControl(input, dataDir)
    const snap = buildWorkerSnapshot({ dataDir, workspace: focusedWorkspace, alerts })
    orca.panels.post('anvil.changed', {})
    void updateStatusBar()
    return snap
  })

  let probing = false
  let lastProbe = 0
  function probeIfNeeded() {
    const cfg = loadConfig(dataDir)
    if (probing || Date.now() - lastProbe < 60000 || !cfg.features?.liveQuota) return
    if (!cfg.features.localProbe && !getInstantQuotaSnapshot(dataDir).stale) return
    probing = true
    lastProbe = Date.now()
    void fetchQuotaSnapshot(cfg.backends.local || {}, {
      dataDir, probeLocal: Boolean(cfg.features.localProbe), backends: getEffectiveBackends(cfg),
    }).then(() => orca.panels.post('anvil.changed', {})).catch(() => {}).finally(() => { probing = false })
  }
  const timer = setInterval(() => {
    if (loadConfig(dataDir).features?.autoRefresh) orca.panels.post('anvil.changed', {})
  }, 120000)
  timer.unref?.()

  orca.panels.handle('anvil.snapshot', async () => {
    probeIfNeeded()
    await refreshWorkspaces()
    const snap = buildWorkerSnapshot({ dataDir, workspace: focusedWorkspace, alerts })
    void updateStatusBar()
    return snap
  })

  orca.panels.handle('anvil.refresh', async () => {
    await refreshWorkspaces()
    const cfg = loadConfig(dataDir)
    const effectiveBackends = getEffectiveBackends(cfg)
    quotaAlerts.setThresholds({ lowQuotaPercent: cfg.reservePercent || 20 })
    let quota = null
    try {
      quota = await fetchQuotaSnapshot(cfg.backends?.local || {}, {
        force: true,
        dataDir,
        probeLocal: true,
        backends: effectiveBackends,
      })
      const fired = quotaAlerts.evaluate(quota)
      for (const a of fired) {
        try {
          await orca.host.call('notifications.show', {
            title: a.kind === 'low_balance' ? 'Anvil Router — Low Balance' : 'Anvil Router — Low Quota',
            body: a.message,
          })
        } catch {
          // notifications capability might be denied
        }
      }
    } catch {
      // non-fatal
    }
    const snap = buildWorkerSnapshot({ dataDir, workspace: focusedWorkspace, alerts, quota })
    void updateStatusBar()
    return snap
  })

  orca.panels.handle('anvil.updateSetting', async (input) => {
    const req = input && typeof input === 'object' ? input : {}
    const key = String(req.key || '')
    const value = req.value

    if (key.startsWith('backend:')) {
      const backendId = key.slice('backend:'.length)
      applyControl({ action: 'backend', id: backendId, value }, dataDir)
    } else if (key === 'repoPolicy') {
      backupConfig(join(dataDir, 'config.json'))
      saveConfig({ features: { repoPolicy: Boolean(value) } }, dataDir)
      syncingSettings = true
      try {
        await orca.settings.set('repoPolicy', Boolean(value))
      } catch {
        // non-fatal
      } finally {
        syncingSettings = false
      }
    } else if (['enabled', 'dlpMode', 'priorityMode', 'writeMode', 'allowLocalToCloudFailover', 'reserveGuard', 'reservePercent'].includes(key)) {
      await applyOrcaSettingToConfig(key, value)
      syncingSettings = true
      try {
        await orca.settings.set(key, value)
      } catch {
        // non-fatal
      } finally {
        syncingSettings = false
      }
    }

    const snap = buildWorkerSnapshot({ dataDir, workspace: focusedWorkspace, alerts })
    orca.panels.post('anvil.changed', {})
    void updateStatusBar()
    return snap
  })

  orca.panels.handle('anvil.crossReview', async (input) => {
    await refreshWorkspaces()
    const req = input && typeof input === 'object' ? input : {}
    const cwd = focusedWorkspace?.path
    if (!cwd) {
      return { ok: false, error: 'No local Git workspace focused in Orca.' }
    }
    const authorVendor = ['google', 'openai', 'anthropic', 'local'].includes(String(req.authorVendor))
      ? String(req.authorVendor)
      : 'google'
    const mode = req.mode === 'consensus' ? 'consensus' : 'single'
    const tier = ['easy', 'medium', 'hard'].includes(String(req.tier)) ? String(req.tier) : 'hard'
    const focus = typeof req.focus === 'string' ? req.focus.slice(0, 500) : ''
    const gitRef = typeof req.gitRef === 'string' ? req.gitRef.trim().slice(0, 120) : ''

    const res = await crossReview({
      cwd,
      authorVendor,
      mode,
      tier,
      focus,
      gitRef,
      allowedWorkspaces: [cwd],
      dataDir,
    })
    orca.panels.post('anvil.changed', {})
    void updateStatusBar()
    return {
      ok: Boolean(res.ok),
      backend: res.backend || '',
      vendor: res.vendor || '',
      output: res.output || '',
      error: res.error || '',
      durationMs: Number(res.durationMs) || 0,
      secretCount: Number(res.dlp?.secretCount) || 0,
      consensus: Boolean(res.consensus),
    }
  })

  orca.panels.handle('anvil.rewind', async (input) => {
    await refreshWorkspaces()
    const cwd = focusedWorkspace?.path
    if (!cwd) return { ok: false, error: 'No local workspace focused.' }
    const checkpointId = typeof input?.checkpointId === 'string' ? input.checkpointId : ''
    const res = await rewindCheckpoint(cwd, { checkpointId, dataDir })
    orca.panels.post('anvil.changed', {})
    return res
  })

  orca.panels.handle('anvil.trustHooks', async () => {
    await refreshWorkspaces()
    const cwd = focusedWorkspace?.path
    if (!cwd) return { ok: false, error: 'No local workspace focused.' }
    const res = trustRepoHooks(cwd, dataDir)
    orca.panels.post('anvil.changed', {})
    return { ok: true, files: res.files || [] }
  })

  orca.panels.handle('anvil.resetHealth', async () => {
    atomicWriteFileSync(join(dataDir, 'health.json'), '{}\n')
    const snap = buildWorkerSnapshot({ dataDir, workspace: focusedWorkspace, alerts })
    orca.panels.post('anvil.changed', {})
    void updateStatusBar()
    return snap
  })

  orca.panels.handle('anvil.clearAlerts', async () => {
    alerts = []
    try {
      await orca.storage.set(ALERTS_STORAGE_KEY, [])
    } catch {
      // non-fatal
    }
    const snap = buildWorkerSnapshot({ dataDir, workspace: focusedWorkspace, alerts })
    orca.panels.post('anvil.changed', {})
    void updateStatusBar()
    return snap
  })

  await updateStatusBar()
  orca.log(`Anvil Router v${getVersion()} activated (dataDir=${dataDir})`)
}
