import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { compactDiff, LocalResponseCache } from './aci.mjs'
import { executeBackend, spawnWithStdin } from './backends.mjs'
import { classifyFailure, FailureClass } from './classify.mjs'
import { ensureDataDir, getDataDir, loadConfig, validateWorkspaceCwd } from './config.mjs'
import * as dlpMod from './dlp.mjs'
import { HealthStore } from './health.mjs'
import { getBackendPluginsMap } from './plugins.mjs'

export function getEffectiveBackends(cfg) {
  return { ...getBackendPluginsMap(cfg), ...(cfg?.backends || {}) }
}

/**
 * Pure deterministic (<1ms) task classifier for auto-routing and telemetry.
 */
export function classifyTask(prompt = '', tier = 'medium', kind = 'delegate') {
  if (kind === 'cross_review') return 'review'
  const text = String(prompt || '')
  if (/\b(?:review|audit|code\s*review|security\s*review|vulnerabilit|diff\b|pull\s*request)\b/i.test(text)) {
    return 'review'
  }
  if (/\b(?:debug|bug|error|exception|stack\s*trace|crash|fix\b|fail(?:ed|ing)?|broken|trace\b)\b/i.test(text)) {
    return 'debug'
  }
  if (/\b(?:refactor|rename|extract|clean\s*up|restructure|simplif|modulariz|dedup)\b/i.test(text)) {
    return 'refactor'
  }
  if (tier === 'easy') return 'easy'
  return 'general'
}

/**
 * Lightweight complexity heuristic; suggests local/cheap execution for short easy tasks.
 */
export function estimateComplexity(prompt = '', tier = 'medium') {
  const text = String(prompt || '')
  const charCount = text.length
  const hasComplexHints = /\b(?:architect|distributed|security\s*audit|migration|concurrency|race\s*condition)\b/i.test(text)
  const level = tier === 'hard' || charCount > 4000 || hasComplexHints
    ? 'hard'
    : (tier === 'easy' && charCount <= 800 ? 'easy' : 'medium')
  return {
    level,
    charCount,
    suggestLocal: tier === 'easy' && charCount <= 800 && !hasComplexHints,
  }
}

function makePrefixHash(systemPrompt = '', prompt = '', cwd = '') {
  const prefix = `${systemPrompt || ''}\n${prompt || ''}`.slice(0, 512)
  return createHash('sha256').update(`${prefix}\0${cwd || ''}`).digest('hex').slice(0, 24)
}

function readJsonSafe(filePath) {
  try {
    if (existsSync(filePath)) {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    }
  } catch {
    // ignore corrupt cache
  }
  return {}
}

function atomicWriteJson(filePath, data) {
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
    writeFileSync(tmpPath, JSON.stringify(data) + '\n', 'utf8')
    renameSync(tmpPath, filePath)
  } catch {
    // non-fatal
  }
}

function readAffinity(dataDir, prefixHash, ttlMs, now) {
  if (!dataDir || !prefixHash) return null
  const store = readJsonSafe(join(dataDir, 'cache', 'affinity.json'))
  const entry = store[prefixHash]
  if (!entry || !entry.backendId || now - entry.ts > ttlMs) return null
  return entry.backendId
}

function writeAffinity(dataDir, prefixHash, backendId, now, ttlMs = 600000) {
  if (!dataDir || !prefixHash || !backendId) return
  const path = join(dataDir, 'cache', 'affinity.json')
  const store = readJsonSafe(path)
  for (const [k, v] of Object.entries(store)) {
    if (!v || now - v.ts > ttlMs) delete store[k]
  }
  store[prefixHash] = { backendId, ts: now }
  const keys = Object.keys(store)
  if (keys.length > 200) {
    keys.sort((a, b) => (store[a]?.ts || 0) - (store[b]?.ts || 0))
    for (let i = 0; i < keys.length - 200; i++) delete store[keys[i]]
  }
  atomicWriteJson(path, store)
}

// Pure-JS Marsaglia-Tsang Gamma & Beta sampler for Thompson Sampling
function sampleGamma(shape) {
  if (shape < 1) return sampleGamma(shape + 1) * Math.pow(Math.random(), 1 / shape)
  const d = shape - 1 / 3
  const c = 1 / Math.sqrt(9 * d)
  while (true) {
    let u1 = 0
    while (u1 === 0) u1 = Math.random()
    const x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * Math.random())
    const v = Math.pow(1 + c * x, 3)
    if (v <= 0) continue
    const u = Math.random()
    if (u < 1 - 0.0331 * x * x * x * x) return d * v
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v
  }
}

function sampleBeta(alpha, beta) {
  const x = sampleGamma(alpha)
  const y = sampleGamma(beta)
  return x + y > 0 ? x / (x + y) : 0.5
}

function recordBanditOutcome(dataDir, taskClass, backendId, ok) {
  if (!dataDir || !taskClass || !backendId) return
  const path = join(dataDir, 'cache', 'bandit.json')
  const store = readJsonSafe(path)
  if (!store[taskClass] || typeof store[taskClass] !== 'object') store[taskClass] = {}
  const cur = store[taskClass][backendId] || { s: 0, f: 0 }
  if (ok) cur.s += 1
  else cur.f += 1
  store[taskClass][backendId] = cur
  atomicWriteJson(path, store)
}

function getQuotaRemaining(quota, backendId) {
  if (!quota || typeof quota !== 'object') return null
  const q = quota[backendId]
  if (!q || typeof q !== 'object') return null
  if (typeof q.remaining === 'number') return q.remaining
  if (q.available === false) return null
  const vals = []
  if (typeof q.primary?.remaining === 'number') vals.push(q.primary.remaining)
  if (typeof q.secondary?.remaining === 'number') vals.push(q.secondary.remaining)
  return vals.length > 0 ? Math.min(...vals) : null
}

function estimateCostUsd(usage, backendId, model = '') {
  if (!usage || backendId === 'local') return 0
  const m = String(model || '').toLowerCase()
  const isMini = /mini|haiku|flash|nano|small/.test(m)
  const inPerM = isMini ? 0.25 : 2.5
  const cachePerM = isMini ? 0.05 : 0.5
  const outPerM = isMini ? 1.25 : 10.0
  const cached = Number(usage.cached) || 0
  const uncachedIn = Math.max(0, (Number(usage.input) || 0) - cached)
  const out = Number(usage.output) || 0
  return Number(((uncachedIn * inPerM + cached * cachePerM + out * outPerM) / 1_000_000).toFixed(6))
}

export function appendLedger(entry, dataDir = getDataDir()) {
  try {
    ensureDataDir(dataDir)
    const ledgerPath = join(dataDir, 'ledger.jsonl')
    appendFileSync(ledgerPath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8')
  } catch {
    // non-fatal
  }
}

export function readLedgerSummary(dataDir = getDataDir(), limit = 200) {
  const empty = {
    totalCalls: 0,
    okCalls: 0,
    dlpRedactions: 0,
    dlpBlocks: 0,
    crossReviews: 0,
    cacheHits: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    estimatedCostUsd: 0,
    estimatedSavedCalls: 0,
    byBackend: {},
    recent: [],
  }
  const ledgerPath = join(dataDir, 'ledger.jsonl')
  if (!existsSync(ledgerPath)) {
    return empty
  }
  const lines = readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean)
  const slice = lines.slice(-limit)
  const summary = { ...empty, byBackend: {}, recent: [] }

  for (const line of slice) {
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    summary.totalCalls += 1
    if (row.ok) summary.okCalls += 1
    if (row.secretCount > 0) summary.dlpRedactions += row.secretCount
    if (row.dlpAction === 'block') summary.dlpBlocks += 1
    if (row.kind === 'cross_review') summary.crossReviews += 1
    const isCacheHit = Boolean(row.cachedHit || row.cached)
    if (isCacheHit) {
      summary.cacheHits += 1
      summary.estimatedSavedCalls += 1
    } else if (row.ok && (row.backend === 'local' || row.vendor === 'local')) {
      summary.estimatedSavedCalls += 1
    }
    if (row.usage && typeof row.usage === 'object') {
      summary.totalInputTokens += Number(row.usage.input) || 0
      summary.totalOutputTokens += Number(row.usage.output) || 0
    }
    if (typeof row.estimatedCostUsd === 'number' && Number.isFinite(row.estimatedCostUsd)) {
      summary.estimatedCostUsd += row.estimatedCostUsd
    }
    if (row.backend) {
      if (!summary.byBackend[row.backend]) summary.byBackend[row.backend] = { calls: 0, ok: 0 }
      summary.byBackend[row.backend].calls += 1
      if (row.ok) summary.byBackend[row.backend].ok += 1
    }
    summary.recent.push(row)
  }
  summary.estimatedCostUsd = Number(summary.estimatedCostUsd.toFixed(6))
  summary.recent = summary.recent.slice(-15).reverse()
  return summary
}

/**
 * Selects ordered backend candidates respecting:
 * - preferredBackend / forceLocal (Anvil AC 34: local never leaks to cloud unless allowed)
 * - Cross-model review vendor exclusion
 * - reserveGuard: demotes cloud backends whose remaining quota <= reservePercent
 * - Sticky Prefix Affinity (within TTL)
 * - Beta Thompson Sampling (once taskClass reaches banditMinSamples)
 * - Cloud-first routing order, Local LLM as final fallback
 */
export function selectCandidates(
  cfg,
  health,
  {
    preferredBackend,
    forceLocal = false,
    excludeVendor = null,
    now = Date.now(),
    quota = null,
    prompt = '',
    systemPrompt = '',
    cwd = '',
    tier = 'medium',
    kind = 'delegate',
    dataDir = null,
  } = {},
) {
  const backends = getEffectiveBackends(cfg)
  const order = Array.isArray(cfg.routingOrder) ? cfg.routingOrder : Object.keys(backends)
  const enabledIds = order.filter((id) => backends[id]?.enabled)
  const isLocalBackend = (id) => id === 'local' || backends[id]?.kind === 'local'

  if (forceLocal || (preferredBackend && isLocalBackend(preferredBackend))) {
    const localOnly = enabledIds.filter((id) => isLocalBackend(id))
    const orderedLocal = preferredBackend && localOnly.includes(preferredBackend)
      ? [preferredBackend, ...localOnly.filter((id) => id !== preferredBackend)]
      : localOnly
    if (!cfg.allowLocalToCloudFailover || forceLocal) {
      return orderedLocal
    }
    const cloudRest = enabledIds.filter((id) => !isLocalBackend(id) && health.isAvailable(id, now))
    return [...orderedLocal, ...cloudRest]
  }

  let pool = enabledIds.filter((id) => health.isAvailable(id, now))
  // If everything is down, still allow trying local backends as last resort if enabled
  if (pool.length === 0) {
    pool = enabledIds.filter((id) => isLocalBackend(id))
  }

  let cloud = pool.filter((id) => !isLocalBackend(id))
  const local = pool.filter((id) => isLocalBackend(id))

  if (excludeVendor) {
    const diffVendor = cloud.filter((id) => backends[id]?.vendor !== excludeVendor)
    const sameVendor = cloud.filter((id) => backends[id]?.vendor === excludeVendor)
    if (diffVendor.length > 0 || local.length > 0) {
      cloud = diffVendor
    } else {
      cloud = sameVendor
    }
  } else if (preferredBackend && cloud.includes(preferredBackend)) {
    return [preferredBackend, ...cloud.filter((id) => id !== preferredBackend), ...local]
  }

  // Reserve Guard: demote low-quota cloud backends to the end of cloud candidates (never hard-block)
  const reserveEnabled = cfg.reserveGuard !== false
  const reservePct = Number.isFinite(cfg.reservePercent) ? cfg.reservePercent : 20
  let normalCloud = []
  let demotedCloud = []
  if (reserveEnabled && quota) {
    for (const id of cloud) {
      const rem = getQuotaRemaining(quota, id)
      if (rem !== null && rem <= reservePct) {
        demotedCloud.push(id)
      } else {
        normalCloud.push(id)
      }
    }
  } else {
    normalCloud = [...cloud]
  }

  // Auto-Routing: Sticky Prefix Affinity > Beta Thompson Sampling
  const autoCfg = cfg.autoRouting || {}
  const autoEnabled = autoCfg.enabled !== false
  let stickyPinned = null

  if (autoEnabled && normalCloud.length > 1 && dataDir) {
    const ttlMs = Number.isFinite(autoCfg.stickyAffinityTtlMs) ? autoCfg.stickyAffinityTtlMs : 600000
    if (prompt || systemPrompt) {
      const prefixHash = makePrefixHash(systemPrompt, prompt, cwd)
      const stickyId = readAffinity(dataDir, prefixHash, ttlMs, now)
      if (stickyId && normalCloud.includes(stickyId)) {
        normalCloud = [stickyId, ...normalCloud.filter((id) => id !== stickyId)]
        stickyPinned = stickyId
      }
    }

    if (!stickyPinned) {
      const minSamples = Number.isFinite(autoCfg.banditMinSamples) ? autoCfg.banditMinSamples : 5
      const taskClass = classifyTask(prompt, tier, kind)
      const banditStore = readJsonSafe(join(dataDir, 'cache', 'bandit.json'))
      const classStats = banditStore[taskClass] || {}
      let totalSamples = 0
      for (const id of normalCloud) {
        const st = classStats[id]
        if (st) totalSamples += (st.s || 0) + (st.f || 0)
      }
      if (totalSamples >= minSamples) {
        const scored = normalCloud.map((id) => {
          const st = classStats[id] || { s: 0, f: 0 }
          return { id, score: sampleBeta((st.s || 0) + 1, (st.f || 0) + 1) }
        })
        scored.sort((a, b) => b.score - a.score)
        normalCloud = scored.map((x) => x.id)
      }
    }
  }

  // If reserveGuard is active, all cloud backends are under reserve, and task is easy/short, prefer local first
  if (reserveEnabled && quota && normalCloud.length === 0 && demotedCloud.length > 0 && local.length > 0) {
    if (estimateComplexity(prompt, tier).suggestLocal) {
      return [...local, ...demotedCloud]
    }
  }

  return [...normalCloud, ...demotedCloud, ...local]
}

export async function runWithFailover({
  kind = 'delegate',
  tier = 'medium',
  prompt,
  systemPrompt = '',
  task = '',
  cwd,
  preferredBackend,
  excludeVendor = null,
  writeModeOverride = null,
  allowedWorkspaces = [],
  dataDir = getDataDir(),
  executor = executeBackend,
  nowFn = () => Date.now(),
  quota = null,
  rehydrate = false,
  gitHash = '',
}) {
  const cfg = loadConfig(dataDir)
  if (!cfg.enabled) {
    return {
      ok: false,
      error: 'Anvil Router is disabled. Enable it via CLI (`anvil-router enable`) or the control panel.',
      attempts: [],
    }
  }

  const safeCwd = validateWorkspaceCwd(cwd, allowedWorkspaces, dataDir)
  const dlp = dlpMod.scanAndRedact(prompt, cfg.dlpMode, { returnVault: Boolean(rehydrate) })
  const sysDlp = systemPrompt
    ? dlpMod.scanAndRedact(systemPrompt, cfg.dlpMode, { returnVault: Boolean(rehydrate) })
    : { text: '', rawText: '', redacted: false, secretCount: 0, findings: [], action: 'allow', forceLocal: false, blocked: false }

  const combinedBlocked = Boolean(dlp.blocked || sysDlp.blocked)
  const combinedForceLocal = Boolean(dlp.forceLocal || sysDlp.forceLocal)
  const combinedSecretCount = (dlp.secretCount || 0) + (sysDlp.secretCount || 0)
  const combinedFindings = [...(dlp.findings || []), ...(sysDlp.findings || [])]
  const combinedAction = combinedBlocked
    ? 'block'
    : combinedForceLocal
      ? 'local-only'
      : (dlp.redacted || sysDlp.redacted)
        ? 'redact'
        : 'allow'

  const taskClass = classifyTask(prompt, tier, kind)

  if (combinedBlocked) {
    appendLedger(
      {
        kind,
        task,
        taskClass,
        ok: false,
        dlpAction: 'block',
        secretCount: combinedSecretCount,
        secretTypes: combinedFindings.map((f) => f.type),
        cached: false,
        cachedHit: false,
        usage: null,
        estimatedCostUsd: 0,
      },
      dataDir,
    )
    return {
      ok: false,
      blockedByDlp: true,
      dlp: { action: combinedAction, secretCount: combinedSecretCount, findings: combinedFindings },
      error: `Blocked by DLP firewall: detected ${combinedSecretCount} secret(s) (${combinedFindings.map((f) => f.type).join(', ')}). Remove secrets or switch dlpMode to "redact" / "local-only".`,
      attempts: [],
    }
  }

  // Cross-review is ALWAYS read-only regardless of global writeMode.
  const effectiveWriteMode = kind === 'cross_review' ? false : (writeModeOverride !== null ? Boolean(writeModeOverride) : Boolean(cfg.writeMode))

  const t0 = nowFn()
  const cacheEnabled = !effectiveWriteMode && cfg.cache?.enabled !== false && !combinedForceLocal
  let cache = null
  let cacheKey = ''
  if (cacheEnabled) {
    cache = new LocalResponseCache(dataDir, {
      ttlMs: cfg.cache?.ttlMs ?? 300000,
      maxEntries: cfg.cache?.maxEntries ?? 100,
    })
    cacheKey = cache.makeKey({
      kind,
      tier,
      prompt: `${sysDlp.text}\n---\n${dlp.text}`,
      gitHash: gitHash || safeCwd,
      authorVendor: excludeVendor || '',
    })
    const hit = cache.get(cacheKey, t0)
    if (hit) {
      if (dlp.vault) dlp.vault.destroy()
  if (sysDlp.vault) sysDlp.vault.destroy()

  const ms = nowFn() - t0
      appendLedger(
        {
          kind,
          task,
          taskClass,
          tier,
          backend: hit.backend,
          vendor: hit.vendor,
          model: hit.model || '',
          writeMode: effectiveWriteMode,
          ok: true,
          ms,
          cached: true,
          cachedHit: true,
          usage: null,
          estimatedCostUsd: 0,
          dlpAction: combinedAction,
          secretCount: combinedSecretCount,
          failoverHops: 0,
        },
        dataDir,
      )
      return {
        ok: true,
        backend: hit.backend,
        vendor: hit.vendor,
        model: hit.model || '',
        writeMode: effectiveWriteMode,
        output: hit.output,
        usage: null,
        cached: true,
        taskClass,
        estimatedCostUsd: 0,
        ms,
        dlp: { action: combinedAction, secretCount: combinedSecretCount, findings: combinedFindings },
        attempts: [],
      }
    }
  }

  const health = new HealthStore(dataDir)
  const candidates = selectCandidates(cfg, health, {
    preferredBackend,
    forceLocal: combinedForceLocal,
    excludeVendor,
    now: nowFn(),
    quota,
    prompt: dlp.text,
    systemPrompt: sysDlp.text,
    cwd: safeCwd,
    tier,
    kind,
    dataDir,
  })

  if (candidates.length === 0) {
    return {
      ok: false,
      error: combinedForceLocal
        ? 'DLP local-only mode requires the Local LLM backend, but it is disabled or unavailable.'
        : 'No enabled/healthy backends available.',
      dlp: { action: combinedAction, secretCount: combinedSecretCount, findings: combinedFindings },
      attempts: [],
    }
  }

  const effectiveBackends = getEffectiveBackends(cfg)
  const attempts = []
  const prefixHash = makePrefixHash(sysDlp.text, dlp.text, safeCwd)
  const affinityTtlMs = cfg.autoRouting?.stickyAffinityTtlMs ?? 600000

  for (const backendId of candidates) {
    const backendCfg = effectiveBackends[backendId]
    const isLocal = backendId === 'local' || backendCfg?.kind === 'local'
    // In local-only mode, rawText may ONLY be sent to local backends; never cloud, never logged.
    const promptToSend = combinedAction === 'local-only' && isLocal ? (dlp.rawText || dlp.text) : dlp.text
    const sysPromptToSend = combinedAction === 'local-only' && isLocal ? (sysDlp.rawText || sysDlp.text) : sysDlp.text

    const res = await executor(backendId, backendCfg, {
      prompt: promptToSend,
      systemPrompt: sysPromptToSend,
      tier,
      cwd: safeCwd,
      writeMode: effectiveWriteMode,
      timeoutMs: cfg.timeoutMs || 120000,
    })

    if (res.ok) {
      const doneAt = nowFn()
      health.recordSuccess(backendId, doneAt)
      recordBanditOutcome(dataDir, taskClass, backendId, true)
      if (cfg.autoRouting?.enabled !== false && !isLocal) {
        writeAffinity(dataDir, prefixHash, backendId, doneAt, affinityTtlMs)
      }

      let finalOutput = res.output
      let inboundWarnings = []
      if (rehydrate) {
        if (dlp.vault) {
          finalOutput = dlp.vault.rehydrate(finalOutput)
          dlp.vault.destroy()
        }
        if (sysDlp.vault) {
          finalOutput = sysDlp.vault.rehydrate(finalOutput)
          sysDlp.vault.destroy()
        }
      } else if (typeof dlpMod.scanInboundOutput === 'function') {
        const inbound = dlpMod.scanInboundOutput(finalOutput)
        finalOutput = inbound.text
        if (Array.isArray(inbound.injectionWarnings) && inbound.injectionWarnings.length > 0) {
          inboundWarnings = inbound.injectionWarnings
        }
      }

      if (cache && cacheKey) {
        cache.set(
          cacheKey,
          {
            backend: backendId,
            vendor: backendCfg.vendor,
            model: res.model || '',
            output: finalOutput,
          },
          doneAt,
        )
      }

      const ms = doneAt - t0
      const usage = res.usage || null
      const estimatedCostUsd = estimateCostUsd(usage, backendId, res.model || '')

      appendLedger(
        {
          kind,
          task,
          taskClass,
          tier,
          backend: backendId,
          vendor: backendCfg.vendor,
          model: res.model || '',
          writeMode: effectiveWriteMode,
          ok: true,
          ms,
          cached: false,
          cachedHit: false,
          usage,
          estimatedCostUsd,
          dlpAction: combinedAction,
          secretCount: combinedSecretCount,
          failoverHops: attempts.length,
        },
        dataDir,
      )
      return {
        ok: true,
        backend: backendId,
        vendor: backendCfg.vendor,
        model: res.model || '',
        writeMode: effectiveWriteMode,
        output: finalOutput,
        usage,
        cached: false,
        taskClass,
        estimatedCostUsd,
        ...(inboundWarnings.length > 0 ? { inboundWarnings } : {}),
        ms,
        dlp: { action: combinedAction, secretCount: combinedSecretCount, findings: combinedFindings },
        attempts: [...attempts, { backend: backendId, ok: true }],
      }
    }

    const failureClass = classifyFailure(res.error, res.code, res.signal)
    health.recordFailure(backendId, failureClass, nowFn(), res.resetAt || 0)
    if (failureClass !== FailureClass.UserError) {
      recordBanditOutcome(dataDir, taskClass, backendId, false)
    }
    attempts.push({ backend: backendId, ok: false, failureClass, error: res.error })

    // Never failover on UserError (e.g. bad path/args)
    if (failureClass === FailureClass.UserError) {
      break
    }
  }

  if (dlp.vault) dlp.vault.destroy()
  if (sysDlp.vault) sysDlp.vault.destroy()

  const ms = nowFn() - t0
  const lastErr = attempts[attempts.length - 1]?.error || 'All backends failed'
  appendLedger(
    {
      kind,
      task,
      taskClass,
      tier,
      backend: attempts[attempts.length - 1]?.backend || '',
      ok: false,
      ms,
      cached: false,
      cachedHit: false,
      usage: null,
      estimatedCostUsd: 0,
      dlpAction: combinedAction,
      secretCount: combinedSecretCount,
      failoverHops: Math.max(0, attempts.length - 1),
    },
    dataDir,
  )

  return {
    ok: false,
    error: `All candidate backends failed (${attempts.map((a) => `${a.backend}:${a.failureClass}`).join(' -> ')}). Last error: ${lastErr}`,
    dlp: { action: combinedAction, secretCount: combinedSecretCount, findings: combinedFindings },
    attempts,
    ms,
  }
}

export async function collectGitDiff(cwd, gitRef = '') {
  const args = gitRef ? ['diff', gitRef] : ['diff', 'HEAD']
  let res = await spawnWithStdin('git', args, { cwd, timeoutMs: 15000 })
  if (!res.ok) {
    // Fallback for repos without HEAD commit yet
    res = await spawnWithStdin('git', ['diff'], { cwd, timeoutMs: 15000 })
  }
  return res.ok ? res.stdout : ''
}

const CROSS_REVIEW_SYSTEM_PROMPT = [
  'You are an independent senior code & security reviewer performing a Cross-Model Review.',
  'Inspect the provided diff/code strictly in READ-ONLY mode. Do NOT modify files.',
  'Report concrete defects grouped by severity: Critical, High, Medium, Low.',
  'For every finding include: file path, approximate line number, what can break or be exploited, and a concise fix.',
  'Focus on: logic bugs, edge cases, race conditions, security/injection/auth flaws, error handling, and regressions.',
  'If no meaningful issues exist, state "No blocking issues found." concisely.',
].join('\n')

export async function crossReview({
  cwd,
  authorVendor = 'google',
  diff = '',
  gitRef = '',
  focus = '',
  tier = 'hard',
  allowedWorkspaces = [],
  dataDir = getDataDir(),
  executor = executeBackend,
  nowFn = () => Date.now(),
  quota = null,
}) {
  const safeCwd = validateWorkspaceCwd(cwd, allowedWorkspaces, dataDir)
  const targetDiff = diff && diff.trim() ? diff : await collectGitDiff(safeCwd, gitRef)
  if (!targetDiff || !targetDiff.trim()) {
    return {
      ok: false,
      error: 'No diff provided and `git diff` returned empty output. Pass `diff` explicitly or make changes in the repository first.',
      attempts: [],
    }
  }

  const clippedDiff = compactDiff(targetDiff, 40000)

  const prompt = [
    focus ? `Review focus: ${focus}` : '',
    `Author vendor: ${authorVendor} (you are reviewing independently from a different model/vendor).`,
    '```diff',
    clippedDiff,
    '```',
    'Reply briefly with structured findings.',
  ]
    .filter(Boolean)
    .join('\n')

  return runWithFailover({
    kind: 'cross_review',
    tier,
    prompt,
    systemPrompt: CROSS_REVIEW_SYSTEM_PROMPT,
    task: focus ? `cross-review: ${focus}` : 'cross-review: git diff',
    cwd: safeCwd,
    excludeVendor: authorVendor,
    writeModeOverride: false,
    allowedWorkspaces,
    dataDir,
    executor,
    nowFn,
    quota,
  })
}
