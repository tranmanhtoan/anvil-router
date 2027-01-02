// Live quota & status fetcher (zero dependencies).
// - Codex: queries `codex app-server --stdio` (`account/rateLimits/read`), with ~/.codex/sessions fallback + CLI probe
// - Claude / OpenCode: probes CLI availability on PATH / EXTRA_PATHS
// - Antigravity: queries local daemon (`hub_*.json` -> RetrieveUserQuotaSummary) with `agy usage --json` fallback
// - Paid API Balances (opt-in when configured): OpenRouter / DeepSeek USD balance with 5m cache
// - Local LLM: probes LM Studio / Ollama / vLLM / oMLX
import { spawn } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { augmentedEnv, checkCommandExists, probeLocalServer, spawnWithStdin } from './backends.mjs'
import { atomicWriteFileSync, getVersion, getDataDir } from './config.mjs'
import { resolveSecret } from './sandbox.mjs'

const CACHE_TTL_MS = 120_000
const BALANCE_CACHE_TTL_MS = 300_000
const balanceCache = new Map()
let cachedSnapshot = null
let cachedAt = 0
let inFlightFetch = null

export function formatResetIn(resetsAtMs, now = Date.now()) {
  if (!resetsAtMs || resetsAtMs <= now) return ''
  const diffMin = Math.max(1, Math.round((resetsAtMs - now) / 60000))
  if (diffMin < 60) return `${diffMin}m`
  const h = Math.floor(diffMin / 60)
  const m = diffMin % 60
  if (h < 24) return m > 0 ? `${h}h ${m}m` : `${h}h`
  const d = Math.floor(h / 24)
  const remH = h % 24
  return remH > 0 ? `${d}d ${remH}h` : `${d}d`
}

function queryCodexAppServer(timeoutMs = 4500) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn('codex', ['app-server', '--stdio'], {
        env: augmentedEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch {
      resolve(null)
      return
    }

    let settled = false
    let buf = ''
    const finish = (val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.kill()
      } catch {}
      resolve(val)
    }

    const timer = setTimeout(() => finish(null), timeoutMs)
    child.on('error', () => finish(null))
    child.on('close', () => finish(null))
    child.stdin?.on('error', () => {})

    child.stdout?.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (msg.id === 1) {
          try {
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n')
            child.stdin.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'account/rateLimits/read',
                params: { excludeResetCreditDetails: false },
              }) + '\n',
            )
          } catch {
            finish(null)
          }
        } else if (msg.id === 2) {
          const res = msg.result
          const rl = res?.rateLimits || res?.rateLimitsByLimitId?.codex
          if (!rl) {
            finish(null)
            return
          }
          const toWin = (w) => {
            if (!w || typeof w.usedPercent !== 'number') return null
            const used = Math.min(100, Math.max(0, Math.round(w.usedPercent)))
            const resetsAt = (Number(w.resetsAt) || 0) * 1000
            return {
              used,
              remaining: 100 - used,
              minutes: Number(w.windowDurationMins) || 0,
              resetsAt,
              resetsIn: formatResetIn(resetsAt),
            }
          }
          finish({
            available: true,
            source: 'app-server',
            plan: String(rl.planType || ''),
            primary: toWin(rl.primary),
            secondary: toWin(rl.secondary),
          })
          return
        }
      }
    })

    try {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { clientInfo: { name: 'anvil-router', version: getVersion() } },
        }) + '\n',
      )
    } catch {
      finish(null)
    }
  })
}

function readCodexSessionFallback() {
  try {
    const sessionsRoot = join(homedir(), '.codex', 'sessions')
    if (!existsSync(sessionsRoot)) return null
    const files = []
    const walk = (dir, depth = 0) => {
      if (depth > 3) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full, depth + 1)
        else if (entry.name.endsWith('.jsonl')) {
          try {
            files.push({ full, mtime: statSync(full).mtimeMs })
          } catch {}
        }
      }
    }
    walk(sessionsRoot)
    files.sort((a, b) => b.mtime - a.mtime)
    for (const f of files.slice(0, 5)) {
      const text = readFileSync(f.full, 'utf8')
      const lines = text.trim().split('\n').reverse()
      for (const line of lines) {
        if (!line.includes('rate_limits')) continue
        try {
          const obj = JSON.parse(line)
          const rl = obj?.payload?.rate_limits || obj?.rate_limits
          if (!rl) continue
          const toWin = (w) => {
            if (!w || typeof w.used_percent !== 'number') return null
            const used = Math.min(100, Math.max(0, Math.round(w.used_percent)))
            const resetsAt = (Number(w.resets_at) || 0) * 1000
            return { used, remaining: 100 - used, minutes: Number(w.window_minutes) || 0, resetsAt, resetsIn: formatResetIn(resetsAt) }
          }
          return {
            available: true,
            source: 'sessions-cache',
            plan: String(rl.plan_type || ''),
            primary: toWin(rl.primary),
            secondary: toWin(rl.secondary),
          }
        } catch {}
      }
    }
  } catch {
    // ignore
  }
  return null
}

export function parseAntigravityUsageJson(data, now = Date.now()) {
  const groups = data?.command?.data?.groups
  if (!Array.isArray(groups) || groups.length === 0) {
    return { available: false, gemini: null, thirdParty: null, pools: [] }
  }

  const parseGroup = (g) => {
    const out = { name: String(g?.name || ''), h5: null, weekly: null }
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      const frac = typeof b?.remaining_fraction === 'number' ? b.remaining_fraction : null
      if (frac === null) continue
      const remaining = Math.min(100, Math.max(0, Math.round(frac * 100)))
      const resetsAt = b?.reset_time ? Date.parse(b.reset_time) : 0
      const entry = {
        remaining,
        used: 100 - remaining,
        resetsAt: Number.isFinite(resetsAt) ? resetsAt : 0,
        resetsIn: Number.isFinite(resetsAt) && resetsAt > now ? formatResetIn(resetsAt, now) : '',
      }
      if (b.window === '5h' || String(b.id || '').includes('5h')) out.h5 = entry
      else if (b.window === 'weekly' || String(b.id || '').includes('weekly')) out.weekly = entry
    }
    return out
  }

  let gemini = null
  let thirdParty = null
  const pools = []

  for (const g of groups) {
    const parsed = parseGroup(g)
    const lower = parsed.name.toLowerCase()
    if (lower.includes('gemini')) {
      gemini = parsed
      if (parsed.h5) pools.push({ label: 'Gemini 5h', ...parsed.h5 })
      if (parsed.weekly) pools.push({ label: 'Gemini 7d', ...parsed.weekly })
    } else {
      thirdParty = parsed
      if (parsed.h5) pools.push({ label: '3P 5h', ...parsed.h5 })
      if (parsed.weekly) pools.push({ label: '3P 7d', ...parsed.weekly })
    }
  }

  return { available: pools.length > 0, gemini, thirdParty, pools }
}

export function parseAntigravityHubJson(data, now = Date.now()) {
  const groups = data?.response?.groups
  if (!Array.isArray(groups) || groups.length === 0) {
    return { available: false, source: 'none', gemini: null, thirdParty: null, pools: [] }
  }

  const normalizedGroups = groups.map((g) => ({
    name: String(g?.displayName || g?.name || ''),
    buckets: (Array.isArray(g?.buckets) ? g.buckets : []).map((b) => ({
      id: b?.id || b?.window || '',
      window: b?.window || '',
      remaining_fraction: typeof b?.remainingFraction === 'number' ? b.remainingFraction : b?.remaining_fraction,
      reset_time: b?.resetTime || b?.reset_time || null,
    })),
  }))

  const parsed = parseAntigravityUsageJson({ command: { data: { groups: normalizedGroups } } }, now)
  return { ...parsed, source: parsed.available ? 'daemon' : 'none' }
}

export async function queryAntigravityHub({
  daemonDir = join(homedir(), '.gemini', 'antigravity', 'daemon'),
  fetchImpl = fetch,
  now = Date.now(),
  timeoutMs = 2500,
} = {}) {
  let files = []
  try {
    const dirStat = lstatSync(daemonDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null
    files = readdirSync(daemonDir).filter((name) => /^hub_.*\.json$/.test(name))
  } catch {
    return null
  }
  if (files.length === 0) return null

  const hubs = []
  for (const name of files) {
    const full = join(daemonDir, name)
    try {
      const info = lstatSync(full)
      if (info.isSymbolicLink() || !info.isFile()) continue
      const parsed = JSON.parse(readFileSync(full, 'utf8'))
      const { pid, httpPort, csrfToken } = parsed || {}
      if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535 || typeof csrfToken !== 'string' || !csrfToken) {
        continue
      }
      try {
        process.kill(pid, 0)
      } catch (err) {
        if (err?.code !== 'EPERM') continue
      }
      hubs.push({ httpPort, csrfToken, mtime: info.mtimeMs })
    } catch {
      // daemon may be rotating hub file
    }
  }

  hubs.sort((a, b) => b.mtime - a.mtime)
  for (const hub of hubs.slice(0, 3)) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetchImpl(`http://127.0.0.1:${hub.httpPort}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'X-Codeium-Csrf-Token': hub.csrfToken,
        },
        body: '{"forceRefresh":true}',
        redirect: 'error',
        signal: controller.signal,
      })
      if (!res.ok) continue
      const json = await res.json()
      const parsed = parseAntigravityHubJson(json, now)
      if (parsed.available) return parsed
    } catch {
      // try next hub
    } finally {
      clearTimeout(timer)
    }
  }
  return null
}

async function queryAntigravityQuota() {
  // Fast-path: query Antigravity local language server daemon directly (~20ms, works without `agy` CLI)
  const fromHub = await queryAntigravityHub()
  if (fromHub?.available) return fromHub

  const agyCandidates = [
    join(homedir(), '.gemini', 'bin', 'agy'),
    'agy',
  ]
  for (const bin of agyCandidates) {
    if (bin.includes('/') && !existsSync(bin)) continue
    const res = await spawnWithStdin(bin, ['usage', '--json'], { timeoutMs: 4000 })
    if (!res.ok || !res.stdout.trim()) {
      if (res.code !== 127) break
      continue
    }
    try {
      const data = JSON.parse(res.stdout)
      const parsed = parseAntigravityUsageJson(data)
      if (parsed.available) return { ...parsed, source: 'cli' }
    } catch {
      // ignore parse errors
    }
    break
  }
  return { available: false, source: 'none', gemini: null, thirdParty: null, pools: [] }
}

function detectBalanceProvider(backendId, backendCfg = {}) {
  const rawUrl = String(backendCfg?.baseUrl || '').trim()
  if (rawUrl) {
    try {
      const origin = new URL(rawUrl).origin.toLowerCase()
      if (origin === 'https://openrouter.ai') return 'openrouter'
      if (origin === 'https://api.deepseek.com') return 'deepseek'
      return null
    } catch {
      return null
    }
  }
  const id = String(backendId || '').toLowerCase()
  if (id === 'openrouter') return 'openrouter'
  if (id === 'deepseek' || id === 'deepseek-official') return 'deepseek'
  return null
}

export async function fetchApiBalances(backends = {}, {
  resolveSecretFn = resolveSecret,
  fetchImpl = fetch,
  now = Date.now(),
  force = false,
  timeoutMs = 4000,
} = {}) {
  const out = {}
  const tasks = []

  for (const [id, cfg] of Object.entries(backends || {})) {
    if (!cfg || typeof cfg !== 'object') continue
    const provider = detectBalanceProvider(id, cfg)
    if (!provider) continue
    const envName = cfg.apiKeyEnv || (provider === 'openrouter' ? 'OPENROUTER_API_KEY' : 'DEEPSEEK_API_KEY')
    const secret = resolveSecretFn(envName)
    if (!secret) continue

    const cached = balanceCache.get(id)
    if (!force && cached && now - cached.at < BALANCE_CACHE_TTL_MS) {
      out[id] = cached.value
      continue
    }

    tasks.push((async () => {
      const url = provider === 'openrouter'
        ? 'https://openrouter.ai/api/v1/credits'
        : 'https://api.deepseek.com/user/balance'
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const res = await fetchImpl(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${secret}` },
          redirect: 'error',
          signal: controller.signal,
        })
        if (!res.ok) {
          const state = res.status === 401 ? 'auth' : res.status === 402 ? 'payment' : res.status === 429 ? 'limited' : 'error'
          out[id] = { ok: false, state, provider, asOf: new Date(now).toISOString() }
          return
        }
        const json = await res.json()
        let entry = null
        if (provider === 'openrouter') {
          const totalCredits = Number(json?.data?.total_credits)
          const totalUsage = Number(json?.data?.total_usage)
          if (Number.isFinite(totalCredits) && Number.isFinite(totalUsage)) {
            entry = {
              ok: true,
              state: 'ok',
              provider,
              currency: 'USD',
              remaining: Number(Math.max(0, totalCredits - totalUsage).toFixed(4)),
              totalCredits,
              totalUsage,
              asOf: new Date(now).toISOString(),
            }
          }
        } else if (provider === 'deepseek') {
          const infos = Array.isArray(json?.balance_infos) ? json.balance_infos : []
          const picked = infos.find((b) => String(b?.currency || '').toUpperCase() === 'USD') || infos[0]
          const total = Number(picked?.total_balance)
          if (picked && Number.isFinite(total)) {
            entry = {
              ok: true,
              state: 'ok',
              provider,
              currency: String(picked.currency || 'USD').toUpperCase(),
              remaining: Number(total.toFixed(4)),
              asOf: new Date(now).toISOString(),
            }
          }
        }
        if (entry) {
          balanceCache.set(id, { at: now, value: entry })
          out[id] = entry
        }
      } catch {
        if (cached) out[id] = { ...cached.value, stale: true }
      } finally {
        clearTimeout(timer)
      }
    })())
  }

  if (tasks.length > 0) await Promise.allSettled(tasks)
  return out
}

export function createQuotaAlertEvaluator({ lowQuotaPercent = 20, lowBalanceUsd = 2 } = {}) {
  const firedQuota = new Map() // key -> Set<cycleKey>
  const firedBalance = new Set()
  let quotaThreshold = Math.max(1, Math.min(90, Math.round(Number(lowQuotaPercent) || 20)))
  let balanceThreshold = Math.max(0.1, Number(lowBalanceUsd) || 2)

  function checkWindow(key, label, remaining, resetsAt, alerts) {
    if (typeof remaining !== 'number' || !Number.isFinite(remaining)) return
    const cycleKey = resetsAt ? String(Math.trunc(Number(resetsAt))) : 'active'
    if (remaining > quotaThreshold) {
      firedQuota.delete(key)
      return
    }
    let fired = firedQuota.get(key)
    if (!fired) {
      fired = new Set()
      firedQuota.set(key, fired)
    }
    if (fired.has(cycleKey)) return
    fired.add(cycleKey)
    while (fired.size > 12) fired.delete(fired.values().next().value)
    alerts.push({
      kind: 'low_quota',
      pool: key,
      label,
      remaining,
      threshold: quotaThreshold,
      cycleKey,
      message: `${label} quota is low: ${remaining}% left (threshold ${quotaThreshold}%). Failover ready.`,
    })
  }

  return {
    setThresholds({ lowQuotaPercent: q, lowBalanceUsd: b } = {}) {
      if (q !== undefined) quotaThreshold = Math.max(1, Math.min(90, Math.round(Number(q) || 20)))
      if (b !== undefined) balanceThreshold = Math.max(0.1, Number(b) || 2)
    },
    evaluate(quota) {
      if (!quota || typeof quota !== 'object') return []
      const alerts = []

      if (quota.codex?.available) {
        if (quota.codex.primary) {
          checkWindow('codex:5h', 'Codex 5h', quota.codex.primary.remaining, quota.codex.primary.resetsAt, alerts)
        }
        if (quota.codex.secondary) {
          checkWindow('codex:7d', 'Codex 7d', quota.codex.secondary.remaining, quota.codex.secondary.resetsAt, alerts)
        }
      }

      if (quota.antigravity?.available && Array.isArray(quota.antigravity.pools)) {
        for (const p of quota.antigravity.pools) {
          checkWindow(`ag:${p.label}`, `Antigravity ${p.label}`, p.remaining, p.resetsAt, alerts)
        }
      }

      if (quota.balances && typeof quota.balances === 'object') {
        for (const [id, bal] of Object.entries(quota.balances)) {
          if (!bal?.ok || String(bal.currency || '').toUpperCase() !== 'USD' || typeof bal.remaining !== 'number') continue
          if (bal.remaining >= balanceThreshold) {
            firedBalance.delete(id)
          } else if (!firedBalance.has(id)) {
            firedBalance.add(id)
            alerts.push({
              kind: 'low_balance',
              pool: id,
              label: id,
              remaining: bal.remaining,
              threshold: balanceThreshold,
              cycleKey: 'balance',
              message: `${id} balance is low: $${bal.remaining.toFixed(2)} left (below $${balanceThreshold.toFixed(2)}).`,
            })
          }
        }
      }

      return alerts
    },
    reset() {
      firedQuota.clear()
      firedBalance.clear()
    },
  }
}

export function describeBackendState(info = {}, now = Date.now()) {
  const {
    id = '',
    kind = 'cli',
    enabled = false,
    available = true,
    healthState = 'healthy',
    lastFailureClass = null,
    downUntil = 0,
    balance = null,
    envName = '',
  } = info

  if (!enabled) {
    return {
      statusLabel: available ? 'Off' : 'Not set up',
      tone: 'neutral',
      resting: false,
      action: null,
      hint: available ? 'Paused by user' : (kind === 'api' || kind === 'openai-compatible' || kind === 'anthropic-api'
        ? `Set ${envName || 'API key'} in env or OS Keychain`
        : kind === 'local'
          ? 'Start LM Studio (:1234) or Ollama (:11434)'
          : `Install ${id} CLI to enable`),
    }
  }

  if (!available) {
    if (kind === 'api' || kind === 'openai-compatible' || kind === 'anthropic-api') {
      return {
        statusLabel: 'Key needed',
        tone: 'warning',
        resting: false,
        action: 'set_key',
        hint: `Set ${envName || 'API key'} in env or OS Keychain, then click Refresh.`,
      }
    }
    if (kind === 'local') {
      return {
        statusLabel: 'Offline',
        tone: 'neutral',
        resting: false,
        action: 'refresh',
        hint: 'Start LM Studio (:1234) or Ollama (:11434), then click Refresh.',
      }
    }
    return {
      statusLabel: 'CLI missing',
      tone: 'warning',
      resting: false,
      action: 'install_cli',
      hint: id === 'codex'
        ? 'Run: npm i -g @openai/codex && codex login'
        : id === 'claude'
          ? 'Run: npm i -g @anthropic-ai/claude-code && claude'
          : id === 'opencode'
            ? 'Run: brew install opencode'
            : `Ensure "${id}" CLI is installed on PATH.`,
    }
  }

  if (balance && balance.ok === false && (balance.state === 'auth' || balance.state === 'payment')) {
    return {
      statusLabel: balance.state === 'payment' ? 'Out of credit' : 'Auth expired',
      tone: 'danger',
      resting: false,
      action: 'reset_health',
      hint: balance.state === 'payment'
        ? 'Billing balance exhausted. Top up credits or rely on failover.'
        : 'API key rejected (401). Update key in env/Keychain and refresh.',
    }
  }

  const isRestingClass = lastFailureClass === 'rate_limited' || lastFailureClass === 'rate_limit' || lastFailureClass === 'quota'
  const remainingRest = downUntil > now ? formatResetIn(downUntil, now) : ''
  if (healthState === 'down' && isRestingClass) {
    return {
      statusLabel: remainingRest ? `Resting · ${remainingRest}` : 'Resting',
      tone: 'warning',
      resting: true,
      action: 'reset_health',
      hint: 'Temporarily cooling down after rate limit. Anvil auto-routes to the next ready backend.',
    }
  }

  if (healthState === 'down') {
    if (lastFailureClass === 'auth_required' || lastFailureClass === 'auth') {
      return {
        statusLabel: 'Auth expired',
        tone: 'danger',
        resting: false,
        action: 'reset_health',
        hint: 'Sign-in or API key expired. Re-authenticate, then click Reset health.',
      }
    }
    if (lastFailureClass === 'billing') {
      return {
        statusLabel: 'Billing limit',
        tone: 'danger',
        resting: false,
        action: 'reset_health',
        hint: 'Provider billing limit reached. Add balance or switch priority.',
      }
    }
    return {
      statusLabel: remainingRest ? `Cooldown · ${remainingRest}` : 'Needs check',
      tone: 'danger',
      resting: false,
      action: 'reset_health',
      hint: lastFailureClass ? `Last error: ${lastFailureClass}. Click Reset health to retry now.` : 'Temporary error. Click Reset health to retry.',
    }
  }

  if (healthState === 'probation') {
    return {
      statusLabel: 'Recovering',
      tone: 'warning',
      resting: false,
      action: null,
      hint: 'Testing recovery on next request.',
    }
  }

  if (balance?.ok && typeof balance.remaining === 'number') {
    const sym = String(balance.currency || 'USD').toUpperCase() === 'USD' ? '$' : `${balance.currency} `
    return {
      statusLabel: `${sym}${balance.remaining.toFixed(2)}`,
      tone: balance.remaining < 2 ? 'warning' : 'success',
      resting: false,
      action: null,
      hint: 'Live balance ready',
    }
  }

  return {
    statusLabel: 'Ready',
    tone: 'success',
    resting: false,
    action: null,
    hint: '',
  }
}

export function readCachedQuotaSnapshot(dataDir = getDataDir()) {
  try {
    const filePath = join(dataDir, 'cache', 'quota.json')
    if (existsSync(filePath)) {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
      if (parsed && typeof parsed === 'object' && parsed.fetchedAt) return parsed
    }
  } catch {
    // ignore corrupt cache
  }
  return null
}

export function getInstantQuotaSnapshot(dataDir = getDataDir()) {
  const now = Date.now()
  if (cachedSnapshot) {
    return { snapshot: cachedSnapshot, stale: now - cachedAt >= CACHE_TTL_MS }
  }
  const disk = readCachedQuotaSnapshot(dataDir)
  if (disk) {
    cachedSnapshot = disk
    cachedAt = Number(disk.fetchedAt) || 0
    return { snapshot: disk, stale: now - cachedAt >= CACHE_TTL_MS }
  }
  return {
    snapshot: {
      fetchedAt: 0,
      codex: { available: false, source: 'none', plan: '', primary: null, secondary: null },
      codexCli: { available: false, path: '' },
      claude: { available: false, path: '' },
      opencode: { available: false, path: '' },
      antigravity: { available: false, source: 'none', gemini: null, thirdParty: null, pools: [] },
      local: { available: false, baseUrl: '', model: '', models: [] },
      balances: {},
    },
    stale: true,
  }
}

export async function fetchQuotaSnapshot(localCfg = {}, { force = false, dataDir = getDataDir(), probeLocal = true, backends = null } = {}) {
  const now = Date.now()
  if (!force && cachedSnapshot && now - cachedAt < CACHE_TTL_MS) {
    return cachedSnapshot
  }
  if (!force && inFlightFetch) {
    return inFlightFetch
  }

  const run = (async () => {
    const prevLocal = cachedSnapshot?.local || { available: false, baseUrl: localCfg?.baseUrl || '', model: localCfg?.model || '', models: [] }
    const [codexLive, agy, local, codexCli, claudeCli, opencodeCli, balances] = await Promise.all([
      queryCodexAppServer(3500),
      queryAntigravityQuota(),
      probeLocal ? probeLocalServer(localCfg) : Promise.resolve(prevLocal),
      checkCommandExists('codex'),
      checkCommandExists('claude'),
      checkCommandExists('opencode'),
      backends ? fetchApiBalances(backends, { force }) : Promise.resolve({}),
    ])

    const codex = codexLive || readCodexSessionFallback() || {
      available: false,
      source: 'none',
      plan: '',
      primary: null,
      secondary: null,
    }

    cachedSnapshot = {
      fetchedAt: Date.now(),
      codex,
      codexCli: { available: codexCli.available, path: codexCli.path },
      claude: { available: claudeCli.available, path: claudeCli.path },
      opencode: { available: opencodeCli.available, path: opencodeCli.path },
      antigravity: agy,
      local,
      balances,
    }
    cachedAt = cachedSnapshot.fetchedAt
    try {
      atomicWriteFileSync(join(dataDir, 'cache', 'quota.json'), JSON.stringify(cachedSnapshot) + '\n')
    } catch {
      // non-fatal
    }
    return cachedSnapshot
  })()

  inFlightFetch = run
  try {
    return await run
  } finally {
    if (inFlightFetch === run) inFlightFetch = null
  }
}

export function formatStatusLine({ config, quota, health }) {
  const parts = []
  const stateIcon = config.enabled ? '●' : '○'
  parts.push(`${stateIcon} Anvil`)

  if (quota?.codex?.available && quota.codex.primary) {
    const p = quota.codex.primary
    const s = quota.codex.secondary
    const reset = p.resetsIn ? ` (${p.resetsIn})` : ''
    const sec = s ? ` · 7d ${s.remaining}%` : ''
    parts.push(`Codex 5h ${p.remaining}%${reset}${sec}`)
  } else {
    const h = health?.codex?.state || 'unknown'
    parts.push(`Codex ${h}`)
  }

  if (quota?.antigravity?.available && quota.antigravity.pools?.length > 0) {
    const top = quota.antigravity.pools[0]
    parts.push(`${top.label} ${top.remaining}%`)
  }

  if (quota?.local?.available) {
    parts.push(`Local ${quota.local.model}`)
  } else if (quota?.opencode?.available) {
    parts.push('OpenCode ready')
  } else {
    parts.push('Local off')
  }

  parts.push(`DLP:${config.dlpMode}`)
  parts.push(config.writeMode ? 'WR' : 'RO')
  return parts.join(' │ ')
}

const DEFAULT_ORDER_WEIGHT = {
  codex: 0,
  claude: 1,
  opencode: 2,
  openai: 3,
  anthropic: 4,
  local: 5,
}

export function computeBackendAvailability({ config = {}, quota = null, backends = null, resolveSecretFn = resolveSecret } = {}) {
  const effective = backends || config.backends || {}
  const probed = Boolean(quota && Number(quota.fetchedAt) > 0)
  const out = {}

  for (const [id, b] of Object.entries(effective)) {
    if (id === 'codex') {
      const avail = Boolean(quota?.codex?.available || quota?.codexCli?.available)
      out[id] = { available: probed ? avail : Boolean(b.enabled), probed, role: 'sub', path: quota?.codexCli?.path || '' }
    } else if (id === 'claude') {
      const avail = Boolean(quota?.claude?.available)
      out[id] = { available: probed ? avail : Boolean(b.enabled), probed, role: 'sub', path: quota?.claude?.path || '' }
    } else if (id === 'opencode') {
      const avail = Boolean(quota?.opencode?.available)
      out[id] = { available: probed ? avail : Boolean(b.enabled), probed, role: 'free-local', path: quota?.opencode?.path || '' }
    } else if (id === 'openai') {
      const envName = b.apiKeyEnv || 'OPENAI_API_KEY'
      const avail = Boolean(resolveSecretFn(envName))
      out[id] = { available: avail, probed: true, role: 'api', envName }
    } else if (id === 'anthropic') {
      const envName = b.apiKeyEnv || 'ANTHROPIC_API_KEY'
      const avail = Boolean(resolveSecretFn(envName))
      out[id] = { available: avail, probed: true, role: 'api', envName }
    } else if (id === 'local') {
      const avail = Boolean(quota?.local?.available)
      out[id] = { available: probed ? avail : Boolean(b.enabled), probed, role: 'local', model: quota?.local?.model || '' }
    } else {
      const hasKey = !b.apiKeyEnv || Boolean(resolveSecretFn(b.apiKeyEnv))
      const avail = b.kind === 'local' ? Boolean(quota?.local?.available) : hasKey
      out[id] = { available: avail, probed: true, role: b.kind === 'local' ? 'local' : 'custom' }
    }
  }

  return out
}

export function reconcileDetectedBackends(config = {}, availability = {}, effectiveBackends = null) {
  const backends = effectiveBackends || config.backends || {}
  const manual = config.manualBackends && typeof config.manualBackends === 'object' ? config.manualBackends : {}
  const currentOrder = Array.isArray(config.routingOrder) ? [...config.routingOrder] : Object.keys(backends)

  // Ensure every known backend exists in routingOrder (e.g. newly added `opencode` for upgraded configs)
  for (const id of Object.keys(backends)) {
    if (!currentOrder.includes(id)) {
      const weight = DEFAULT_ORDER_WEIGHT[id] ?? 99
      let insertAt = currentOrder.length
      for (let i = 0; i < currentOrder.length; i++) {
        if ((DEFAULT_ORDER_WEIGHT[currentOrder[i]] ?? 99) > weight) {
          insertAt = i
          break
        }
      }
      currentOrder.splice(insertAt, 0, id)
    }
  }

  let changed = false
  const nextBuiltInBackends = {}
  const effectiveEnabled = {}

  for (const id of Object.keys(backends)) {
    const isBuiltIn = Boolean(config.backends?.[id])
    const info = availability[id]
    let enabled = Boolean(backends[id]?.enabled)

    if (isBuiltIn && info?.probed && typeof manual[id] !== 'boolean') {
      if (enabled !== info.available) {
        enabled = info.available
        changed = true
      }
    }
    effectiveEnabled[id] = enabled
    if (isBuiltIn) {
      nextBuiltInBackends[id] = { enabled }
    }
  }

  const groupOf = (id) => {
    const avail = availability[id]?.available !== false
    const on = effectiveEnabled[id]
    if (avail && on) return 0
    if (avail && !on) return 1
    return 2
  }

  const baseIdx = new Map(currentOrder.map((id, i) => [id, i]))
  const nextOrder = [...currentOrder].sort((a, b) => {
    const ga = groupOf(a)
    const gb = groupOf(b)
    if (ga !== gb) return ga - gb
    return (baseIdx.get(a) ?? 999) - (baseIdx.get(b) ?? 999)
  })

  const origOrder = Array.isArray(config.routingOrder) ? config.routingOrder : []
  if (origOrder.length !== nextOrder.length || origOrder.some((id, i) => id !== nextOrder[i])) {
    changed = true
  }

  return { changed, nextBuiltInBackends, nextRoutingOrder: nextOrder }
}
