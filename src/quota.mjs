// Live quota & status fetcher (zero dependencies).
// - Codex: queries `codex app-server --stdio` (`account/rateLimits/read`), with ~/.codex/sessions fallback
// - Antigravity: queries `agy usage --json` if available
// - Local LLM: probes LM Studio / Ollama / vLLM / oMLX
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { augmentedEnv, checkCommandExists, probeLocalServer, spawnWithStdin } from './backends.mjs'
import { atomicWriteFileSync, getDataDir } from './config.mjs'

const CACHE_TTL_MS = 25_000
let cachedSnapshot = null
let cachedAt = 0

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
    const res = await spawnWithStdin(bin, ['usage', '--json'], { timeoutMs: 8000 })
    if (!res.ok || !res.stdout.trim()) continue
    try {
      const data = JSON.parse(res.stdout)
      const parsed = parseAntigravityUsageJson(data)
      if (parsed.available) return parsed
    } catch {
      // ignore parse errors
    }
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

export async function fetchQuotaSnapshot(localCfg = {}, { force = false, dataDir = getDataDir() } = {}) {
  const now = Date.now()
  if (!force && cachedSnapshot && now - cachedAt < CACHE_TTL_MS) {
    return cachedSnapshot
  }

  const [codexLive, agy, local, claudeCli] = await Promise.all([
    queryCodexAppServer(4000),
    queryAntigravityQuota(),
    probeLocalServer(localCfg),
    checkCommandExists('claude'),
  ])

  const codex = codexLive || readCodexSessionFallback() || {
    available: false,
    source: 'none',
    plan: '',
    primary: null,
    secondary: null,
  }

  cachedSnapshot = {
    fetchedAt: now,
    codex,
    claude: { available: claudeCli.available, path: claudeCli.path },
    antigravity: agy,
    local,
  }
  cachedAt = now
  try {
    atomicWriteFileSync(join(dataDir, 'cache', 'quota.json'), JSON.stringify(cachedSnapshot) + '\n')
  } catch {
    // non-fatal
  }
  return cachedSnapshot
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
  } else {
    parts.push('Local off')
  }

  parts.push(`DLP:${config.dlpMode}`)
  parts.push(config.writeMode ? 'WR' : 'RO')
  return parts.join(' │ ')
}
