import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { atomicWriteFileSync, getVersion, getDataDir, loadConfig, saveConfig } from './config.mjs'
import { discoverInstalledExtensions } from './ide-discovery.mjs'

const MANIFEST_REL_PATH = join('cache', 'mcp-manifests.json')
const PROTECTED_SERVERS = new Set(['anvil-router', 'anvil_router'])
const SUPPORTED_IMPORT_IDES = new Set(['antigravity', 'cursor', 'claude-code', 'kiro'])
const DEFAULT_PROTOCOL_VERSION = '2025-03-26'

export function getManifestCachePath(dataDir = getDataDir()) {
  return join(dataDir, MANIFEST_REL_PATH)
}

export function readManifestCache(dataDir = getDataDir()) {
  const filePath = getManifestCachePath(dataDir)
  try {
    if (existsSync(filePath)) {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''))
      if (parsed && typeof parsed === 'object' && parsed.servers && typeof parsed.servers === 'object') {
        return parsed
      }
    }
  } catch {
    // Fallback to empty cache on corrupt JSON
  }
  return { updatedAt: null, servers: {} }
}

export function writeManifestCache(cache, dataDir = getDataDir()) {
  const filePath = getManifestCachePath(dataDir)
  const payload = {
    updatedAt: cache?.updatedAt || new Date().toISOString(),
    servers: cache?.servers && typeof cache.servers === 'object' ? cache.servers : {},
  }
  atomicWriteFileSync(filePath, JSON.stringify(payload, null, 2) + '\n')
  return payload
}

function tokenize(text) {
  if (!text) return []
  return String(text)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

function trigrams(text) {
  const norm = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const out = new Set()
  if (!norm) return out
  if (norm.length < 3) {
    out.add(norm)
    return out
  }
  for (let i = 0; i <= norm.length - 3; i++) {
    out.add(norm.slice(i, i + 3))
  }
  return out
}

function trigramOverlap(queryTris, docTris) {
  if (queryTris.size === 0 || docTris.size === 0) return 0
  let hits = 0
  for (const tri of queryTris) {
    if (docTris.has(tri)) hits++
  }
  return hits / queryTris.size
}

function countTokens(tokens) {
  const map = new Map()
  for (const t of tokens) {
    map.set(t, (map.get(t) || 0) + 1)
  }
  return map
}

function collectEnabledTools(dataDir, serverIdFilter = '') {
  const cache = readManifestCache(dataDir)
  const cfg = loadConfig(dataDir)
  const proxyServers = cfg?.mcpProxy?.servers && typeof cfg.mcpProxy.servers === 'object'
    ? cfg.mcpProxy.servers
    : {}

  const docs = []
  for (const [sId, entry] of Object.entries(cache.servers || {})) {
    if (serverIdFilter && sId !== serverIdFilter) continue
    if (proxyServers[sId] && proxyServers[sId].enabled === false) continue
    const tools = Array.isArray(entry?.tools) ? entry.tools : []
    for (const tool of tools) {
      if (!tool?.name) continue
      docs.push({
        serverId: sId,
        name: String(tool.name),
        description: String(tool.description || ''),
      })
    }
  }
  return docs
}

export function searchTools(query, { limit = 10, dataDir = getDataDir(), serverId = '' } = {}) {
  const maxResults = Math.max(1, Number(limit) || 10)
  const docs = collectEnabledTools(dataDir, serverId)
  if (docs.length === 0) return []

  const qRaw = String(query || '').trim()
  if (!qRaw) {
    return docs
      .sort((a, b) => a.serverId.localeCompare(b.serverId) || a.name.localeCompare(b.name))
      .slice(0, maxResults)
      .map((d) => ({ serverId: d.serverId, name: d.name, description: d.description, score: 1 }))
  }

  const qLower = qRaw.toLowerCase()
  const qTokens = tokenize(qRaw)
  const qUnique = Array.from(new Set(qTokens))
  const qTris = trigrams(qRaw)

  const prepared = docs.map((d) => {
    const nameTokens = tokenize(d.name)
    const descTokens = tokenize(d.description)
    const serverTokens = tokenize(d.serverId)
    const nameFreq = countTokens(nameTokens)
    const descFreq = countTokens(descTokens)
    const serverFreq = countTokens(serverTokens)
    const allTerms = new Set([...nameTokens, ...descTokens, ...serverTokens])
    const dl = nameTokens.length * 3 + descTokens.length + serverTokens.length
    return { d, nameFreq, descFreq, serverFreq, allTerms, dl }
  })

  const N = prepared.length
  const avgdl = prepared.reduce((sum, p) => sum + p.dl, 0) / Math.max(1, N)
  const df = new Map()
  for (const term of qUnique) {
    let count = 0
    for (const p of prepared) {
      if (p.allTerms.has(term)) count++
    }
    df.set(term, count)
  }

  const k1 = 1.5
  const b = 0.75
  const scored = []

  for (const p of prepared) {
    let bm25 = 0
    for (const term of qUnique) {
      const tf = (p.nameFreq.get(term) || 0) * 3.0 + (p.serverFreq.get(term) || 0) * 1.2 + (p.descFreq.get(term) || 0)
      if (tf <= 0) continue
      const termDf = df.get(term) || 0
      const idf = Math.log(1 + (N - termDf + 0.5) / (termDf + 0.5))
      bm25 += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (p.dl / Math.max(1, avgdl)))))
    }

    const nameLower = p.d.name.toLowerCase()
    const descLower = p.d.description.toLowerCase()
    let bonus = 0
    if (nameLower === qLower) bonus += 4.0
    else if (nameLower.includes(qLower)) bonus += 2.0
    else if (descLower.includes(qLower)) bonus += 0.8

    const triScore = trigramOverlap(qTris, trigrams(`${p.d.name} ${p.d.description}`)) * 1.5
    const total = bm25 + bonus + (triScore >= 0.3 ? triScore : 0)

    if (total > 0) {
      scored.push({
        serverId: p.d.serverId,
        name: p.d.name,
        description: p.d.description,
        score: Number(total.toFixed(4)),
      })
    }
  }

  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
  return scored.slice(0, maxResults)
}

export function describeTool(serverId, toolName, { dataDir = getDataDir() } = {}) {
  if (!serverId || !toolName) return null
  const cache = readManifestCache(dataDir)
  const tools = cache.servers?.[serverId]?.tools
  if (!Array.isArray(tools)) return null
  const found = tools.find((t) => t?.name === toolName)
  if (!found) return null
  return {
    serverId,
    name: found.name,
    description: found.description || '',
    inputSchema: found.inputSchema || { type: 'object', properties: {} },
  }
}

export class LazyMcpPool {
  constructor({ dataDir = getDataDir(), idleTtlMs = 300000, requestTimeoutMs = 30000 } = {}) {
    this.dataDir = dataDir
    this.idleTtlMs = Math.max(10, Number(idleTtlMs) || 300000)
    this.requestTimeoutMs = Math.max(100, Number(requestTimeoutMs) || 30000)
    this.active = new Map()
  }

  getActiveServerIds() {
    return Array.from(this.active.keys())
  }

  _resolveServerConfig(serverId, serverCfg) {
    if (serverCfg && typeof serverCfg === 'object') return serverCfg
    const cfg = loadConfig(this.dataDir)
    const fromCfg = cfg?.mcpProxy?.servers?.[serverId]
    if (!fromCfg) {
      throw new Error(`MCP proxy server "${serverId}" is not configured.`)
    }
    if (fromCfg.enabled === false) {
      throw new Error(`MCP proxy server "${serverId}" is disabled.`)
    }
    return fromCfg
  }

  _touch(serverId, entry) {
    entry.lastUsedAt = Date.now()
    if (entry.timer) clearTimeout(entry.timer)
    if (entry.pending.size || this.active.get(serverId) !== entry) return
    const timer = setTimeout(() => {
      this._killServer(serverId, 'idle timeout')
    }, this.idleTtlMs)
    if (typeof timer.unref === 'function') timer.unref()
    entry.timer = timer
  }

  _killServer(serverId, reason = 'disposed') {
    const entry = this.active.get(serverId)
    if (!entry) return
    this.active.delete(serverId)

    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    for (const [, waiter] of entry.pending) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error(`MCP server "${serverId}" closed (${reason})`))
    }
    entry.pending.clear()

    try {
      entry.rl?.close()
    } catch {
      // ignore
    }
    try {
      entry.child.stdin?.end()
    } catch {
      // ignore
    }
    try {
      if (entry.child.exitCode === null && !entry.child.killed) {
        entry.child.kill('SIGTERM')
        const forceTimer = setTimeout(() => {
          try {
            if (entry.child.exitCode === null) entry.child.kill('SIGKILL')
          } catch {
            // ignore
          }
        }, 1000)
        if (typeof forceTimer.unref === 'function') forceTimer.unref()
      }
    } catch {
      // ignore
    }
  }

  _sendRaw(entry, msg) {
    entry.child.stdin.write(JSON.stringify(msg) + '\n')
  }

  _rpc(serverId, entry, method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = entry.nextId++
      const timer = setTimeout(() => {
        entry.pending.delete(id)
        reject(new Error(`MCP request "${method}" to "${serverId}" timed out after ${this.requestTimeoutMs}ms`))
      }, this.requestTimeoutMs)
      if (typeof timer.unref === 'function') timer.unref()

      entry.pending.set(id, { resolve, reject, timer })
      this._touch(serverId, entry)
      try {
        this._sendRaw(entry, { jsonrpc: '2.0', id, method, params })
      } catch (err) {
        clearTimeout(timer)
        entry.pending.delete(id)
        reject(err)
      }
    }).finally(() => this._touch(serverId, entry))
  }

  async _ensureServer(serverId, serverCfg) {
    const existing = this.active.get(serverId)
    if (existing) {
      await existing.initPromise
      this._touch(serverId, existing)
      return existing
    }

    const cfg = this._resolveServerConfig(serverId, serverCfg)
    if (!cfg.command || typeof cfg.command !== 'string') {
      throw new Error(`MCP proxy server "${serverId}" is missing a valid stdio command.`)
    }

    const child = spawn(cfg.command, Array.isArray(cfg.args) ? cfg.args : [], {
      cwd: cfg.cwd || undefined,
      env: { ...process.env, ...(cfg.env && typeof cfg.env === 'object' ? cfg.env : {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const rl = createInterface({ input: child.stdout })
    const entry = {
      child,
      rl,
      pending: new Map(),
      nextId: 1,
      lastUsedAt: Date.now(),
      timer: null,
      initPromise: null,
    }

    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let msg
      try {
        msg = JSON.parse(trimmed)
      } catch {
        return
      }
      if (msg && msg.id !== undefined && entry.pending.has(msg.id)) {
        const waiter = entry.pending.get(msg.id)
        entry.pending.delete(msg.id)
        clearTimeout(waiter.timer)
        if (msg.error) {
          waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        } else {
          waiter.resolve(msg.result)
        }
      }
    })

    child.on('error', (err) => {
      if (this.active.get(serverId) === entry) {
        this._killServer(serverId, err.message)
      }
    })

    child.on('exit', (code, signal) => {
      if (this.active.get(serverId) === entry) {
        this._killServer(serverId, `exited code=${code} signal=${signal}`)
      }
    })

    this.active.set(serverId, entry)
    this._touch(serverId, entry)

    entry.initPromise = (async () => {
      try {
        await this._rpc(serverId, entry, 'initialize', {
          protocolVersion: DEFAULT_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'anvil-router-proxy', version: getVersion() },
        })
        this._sendRaw(entry, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
      } catch (err) {
        this._killServer(serverId, `init failed: ${err.message}`)
        throw err
      }
    })()

    await entry.initPromise
    this._touch(serverId, entry)
    return entry
  }

  async refreshServerManifest(serverId, serverCfg) {
    const entry = await this._ensureServer(serverId, serverCfg)
    const tools = []
    let cursor

    do {
      const params = cursor ? { cursor } : {}
      const res = await this._rpc(serverId, entry, 'tools/list', params)
      this._touch(serverId, entry)
      if (Array.isArray(res?.tools)) {
        for (const t of res.tools) {
          if (!t?.name) continue
          tools.push({
            name: String(t.name),
            description: String(t.description || ''),
            inputSchema: t.inputSchema && typeof t.inputSchema === 'object'
              ? t.inputSchema
              : { type: 'object', properties: {} },
          })
        }
      }
      cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null
    } while (cursor)

    const now = new Date().toISOString()
    const cache = readManifestCache(this.dataDir)
    cache.updatedAt = now
    cache.servers[serverId] = { tools, updatedAt: now }
    writeManifestCache(cache, this.dataDir)
    return { serverId, tools, updatedAt: now }
  }

  async callTool(serverId, toolName, args = {}, serverCfg) {
    if (!toolName) throw new Error('toolName is required')
    const entry = await this._ensureServer(serverId, serverCfg)
    this._touch(serverId, entry)
    const result = await this._rpc(serverId, entry, 'tools/call', {
      name: String(toolName),
      arguments: args && typeof args === 'object' ? args : {},
    })
    this._touch(serverId, entry)
    return result
  }

  dispose() {
    for (const serverId of Array.from(this.active.keys())) {
      this._killServer(serverId, 'disposed')
    }
  }
}

export function importIdeMcpServers(ideName = 'all', { dataDir = getDataDir(), home = homedir() } = {}) {
  const target = String(ideName || 'all').toLowerCase()
  if (target !== 'all' && !SUPPORTED_IMPORT_IDES.has(target)) {
    throw new Error(`Unsupported IDE "${ideName}". Expected one of: antigravity, cursor, claude-code, kiro, all.`)
  }

  const discovered = discoverInstalledExtensions({ home }).filter(
    (item) => item.kind === 'mcp' && SUPPORTED_IMPORT_IDES.has(item.ide) && (target === 'all' || item.ide === target)
  )

  const fileCache = new Map()
  const readJsonOnce = (filePath) => {
    if (fileCache.has(filePath)) return fileCache.get(filePath)
    let parsed = null
    try {
      if (existsSync(filePath)) {
        parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''))
      }
    } catch {
      parsed = null
    }
    fileCache.set(filePath, parsed)
    return parsed
  }

  const imported = []
  const skipped = []
  const toSave = {}

  for (const item of discovered) {
    if (item.protected || PROTECTED_SERVERS.has(item.id)) {
      skipped.push(item.id)
      continue
    }

    const rawFile = readJsonOnce(item.path)
    const rawEntry = rawFile?.mcpServers?.[item.id] ?? rawFile?._disabledMcpServers?.[item.id]
    if (!rawEntry || typeof rawEntry !== 'object' || typeof rawEntry.command !== 'string' || !rawEntry.command.trim()) {
      skipped.push(item.id)
      continue
    }

    const serverDef = {
      enabled: item.enabled !== false,
      command: rawEntry.command.trim(),
      args: Array.isArray(rawEntry.args) ? rawEntry.args.map(String) : [],
      sourceIde: item.ide,
    }
    if (rawEntry.env && typeof rawEntry.env === 'object' && !Array.isArray(rawEntry.env)) {
      serverDef.env = { ...rawEntry.env }
    }
    if (typeof rawEntry.cwd === 'string' && rawEntry.cwd.trim()) {
      serverDef.cwd = rawEntry.cwd.trim()
    }

    toSave[item.id] = serverDef
    imported.push(item.id)
  }

  if (imported.length > 0) {
    saveConfig({ mcpProxy: { servers: toSave } }, dataDir)
  }

  return { imported, skipped }
}
