import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { executeBackend, spawnWithStdin } from './backends.mjs'
import { classifyFailure, FailureClass } from './classify.mjs'
import { ensureDataDir, getDataDir, loadConfig, validateWorkspaceCwd } from './config.mjs'
import { scanAndRedact } from './dlp.mjs'
import { HealthStore } from './health.mjs'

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
  const ledgerPath = join(dataDir, 'ledger.jsonl')
  if (!existsSync(ledgerPath)) {
    return { totalCalls: 0, okCalls: 0, dlpRedactions: 0, dlpBlocks: 0, crossReviews: 0, byBackend: {}, recent: [] }
  }
  const lines = readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean)
  const slice = lines.slice(-limit)
  const summary = { totalCalls: 0, okCalls: 0, dlpRedactions: 0, dlpBlocks: 0, crossReviews: 0, byBackend: {}, recent: [] }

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
    if (row.backend) {
      if (!summary.byBackend[row.backend]) summary.byBackend[row.backend] = { calls: 0, ok: 0 }
      summary.byBackend[row.backend].calls += 1
      if (row.ok) summary.byBackend[row.backend].ok += 1
    }
    summary.recent.push(row)
  }
  summary.recent = summary.recent.slice(-15).reverse()
  return summary
}

/**
 * Selects ordered backend candidates respecting:
 * - Cloud-first routing order, Local LLM as final fallback
 * - Health/probation availability
 * - Anvil AC 34: if 'local' is explicitly requested or forced by DLP local-only,
 *   NEVER leak/failover to cloud unless allowLocalToCloudFailover is true.
 * - Cross-model review: exclude authorVendor first, falling back to local or remaining only if needed.
 */
export function selectCandidates(cfg, health, { preferredBackend, forceLocal = false, excludeVendor = null, now = Date.now() } = {}) {
  const order = Array.isArray(cfg.routingOrder) ? cfg.routingOrder : Object.keys(cfg.backends || {})
  const enabledIds = order.filter((id) => cfg.backends?.[id]?.enabled)

  if (forceLocal || preferredBackend === 'local') {
    const localOnly = enabledIds.filter((id) => id === 'local')
    if (!cfg.allowLocalToCloudFailover || forceLocal) {
      return localOnly
    }
    const cloudRest = enabledIds.filter((id) => id !== 'local' && health.isAvailable(id, now))
    return [...localOnly, ...cloudRest]
  }

  let pool = enabledIds.filter((id) => health.isAvailable(id, now))
  // If everything is down, still allow trying 'local' as last resort if enabled
  if (pool.length === 0 && enabledIds.includes('local')) {
    pool = ['local']
  }

  // Keep local strictly at the end (final fallback), sort cloud candidates by track-record tie-broken by configured order
  const cloud = pool.filter((id) => id !== 'local')
  const local = pool.filter((id) => id === 'local')

  if (excludeVendor) {
    const diffVendor = cloud.filter((id) => cfg.backends?.[id]?.vendor !== excludeVendor)
    const sameVendor = cloud.filter((id) => cfg.backends?.[id]?.vendor === excludeVendor)
    // Prefer different-vendor cloud -> local -> (never same-vendor if cross-vendor or local exist)
    if (diffVendor.length > 0 || local.length > 0) {
      pool = [...diffVendor, ...local]
    } else {
      pool = sameVendor
    }
  } else if (preferredBackend && cloud.includes(preferredBackend)) {
    pool = [preferredBackend, ...cloud.filter((id) => id !== preferredBackend), ...local]
  } else {
    pool = [...cloud, ...local]
  }

  return pool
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
  const dlp = scanAndRedact(prompt, cfg.dlpMode)

  if (dlp.blocked) {
    appendLedger(
      {
        kind,
        task,
        ok: false,
        dlpAction: 'block',
        secretCount: dlp.secretCount,
        secretTypes: dlp.findings.map((f) => f.type),
      },
      dataDir,
    )
    return {
      ok: false,
      blockedByDlp: true,
      dlp: { action: dlp.action, secretCount: dlp.secretCount, findings: dlp.findings },
      error: `Blocked by DLP firewall: detected ${dlp.secretCount} secret(s) (${dlp.findings.map((f) => f.type).join(', ')}). Remove secrets or switch dlpMode to "redact" / "local-only".`,
      attempts: [],
    }
  }

  const health = new HealthStore(dataDir)
  const candidates = selectCandidates(cfg, health, {
    preferredBackend,
    forceLocal: dlp.forceLocal,
    excludeVendor,
    now: nowFn(),
  })

  if (candidates.length === 0) {
    return {
      ok: false,
      error: dlp.forceLocal
        ? 'DLP local-only mode requires the Local LLM backend, but it is disabled or unavailable.'
        : 'No enabled/healthy backends available.',
      dlp: { action: dlp.action, secretCount: dlp.secretCount, findings: dlp.findings },
      attempts: [],
    }
  }

  // Cross-review is ALWAYS read-only regardless of global writeMode.
  const effectiveWriteMode = kind === 'cross_review' ? false : (writeModeOverride !== null ? Boolean(writeModeOverride) : Boolean(cfg.writeMode))

  const attempts = []
  const t0 = nowFn()

  for (const backendId of candidates) {
    const backendCfg = cfg.backends[backendId]
    const res = await executor(backendId, backendCfg, {
      prompt: dlp.text,
      systemPrompt,
      tier,
      cwd: safeCwd,
      writeMode: effectiveWriteMode,
      timeoutMs: cfg.timeoutMs || 120000,
    })

    if (res.ok) {
      health.recordSuccess(backendId, nowFn())
      const ms = nowFn() - t0
      appendLedger(
        {
          kind,
          task,
          tier,
          backend: backendId,
          vendor: backendCfg.vendor,
          model: res.model || '',
          writeMode: effectiveWriteMode,
          ok: true,
          ms,
          dlpAction: dlp.action,
          secretCount: dlp.secretCount,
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
        output: res.output,
        usage: res.usage || null,
        ms,
        dlp: { action: dlp.action, secretCount: dlp.secretCount, findings: dlp.findings },
        attempts: [...attempts, { backend: backendId, ok: true }],
      }
    }

    const failureClass = classifyFailure(res.error, res.code, res.signal)
    health.recordFailure(backendId, failureClass, nowFn())
    attempts.push({ backend: backendId, ok: false, failureClass, error: res.error })

    // Never failover on UserError (e.g. bad path/args)
    if (failureClass === FailureClass.UserError) {
      break
    }
  }

  const ms = nowFn() - t0
  const lastErr = attempts[attempts.length - 1]?.error || 'All backends failed'
  appendLedger(
    {
      kind,
      task,
      tier,
      backend: attempts[attempts.length - 1]?.backend || '',
      ok: false,
      ms,
      dlpAction: dlp.action,
      secretCount: dlp.secretCount,
      failoverHops: Math.max(0, attempts.length - 1),
    },
    dataDir,
  )

  return {
    ok: false,
    error: `All candidate backends failed (${attempts.map((a) => `${a.backend}:${a.failureClass}`).join(' -> ')}). Last error: ${lastErr}`,
    dlp: { action: dlp.action, secretCount: dlp.secretCount, findings: dlp.findings },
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

  const MAX_DIFF_CHARS = 40000
  const clippedDiff =
    targetDiff.length > MAX_DIFF_CHARS
      ? targetDiff.slice(0, MAX_DIFF_CHARS) + `\n\n... [diff truncated at ${MAX_DIFF_CHARS} chars]`
      : targetDiff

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
  })
}
