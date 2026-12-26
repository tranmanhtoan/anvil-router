// Live quota & status fetcher (zero dependencies).
// - Codex: queries `codex app-server --stdio` (`account/rateLimits/read`), with ~/.codex/sessions fallback + CLI probe
// - Claude / OpenCode: probes CLI availability on PATH / EXTRA_PATHS
// - Antigravity: queries `agy usage --json` if available
// - Local LLM: probes LM Studio / Ollama / vLLM / oMLX
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { augmentedEnv, checkCommandExists, probeLocalServer, spawnWithStdin } from './backends.mjs'
import { atomicWriteFileSync, getDataDir } from './config.mjs'
import { resolveSecret } from './sandbox.mjs'

const CACHE_TTL_MS = 120_000
let cachedSnapshot = null
let cachedAt = 0
let inFlightFetch = null

function formatResetIn(resetsAtMs, now = Date.now()) {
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
          params: { clientInfo: { name: 'anvil-router', version: '1.0.0' } },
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

async function queryAntigravityQuota() {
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
      if (parsed.available) return parsed
    } catch {
      // ignore parse errors
    }
    break
  }
  return { available: false, gemini: null, thirdParty: null, pools: [] }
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
      antigravity: { available: false, gemini: null, thirdParty: null, pools: [] },
      local: { available: false, baseUrl: '', model: '', models: [] },
    },
    stale: true,
  }
}

export async function fetchQuotaSnapshot(localCfg = {}, { force = false, dataDir = getDataDir(), probeLocal = true } = {}) {
  const now = Date.now()
  if (!force && cachedSnapshot && now - cachedAt < CACHE_TTL_MS) {
    return cachedSnapshot
  }
  if (!force && inFlightFetch) {
    return inFlightFetch
  }

  const run = (async () => {
    const prevLocal = cachedSnapshot?.local || { available: false, baseUrl: localCfg?.baseUrl || '', model: localCfg?.model || '', models: [] }
    const [codexLive, agy, local, codexCli, claudeCli, opencodeCli] = await Promise.all([
      queryCodexAppServer(3500),
      queryAntigravityQuota(),
      probeLocal ? probeLocalServer(localCfg) : Promise.resolve(prevLocal),
      checkCommandExists('codex'),
      checkCommandExists('claude'),
      checkCommandExists('opencode'),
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
