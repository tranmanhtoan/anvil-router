// Agent-Computer Interface (ACI) utilities: diff compaction, output compaction,
// and lightweight file-backed local response cache (zero dependencies).
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getDataDir } from './config.mjs'

const LOW_SIGNAL_FILE_RE =
  /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|Gemfile\.lock|poetry\.lock|composer\.lock|go\.sum|bun\.lockb?|Podfile\.lock)$|\.(?:min\.js|min\.css|map|snap|pb\.go)$|(?:^|\/)(?:__snapshots__|dist|build|vendor)\/|\.generated\.[^/]+$/i

const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07]*(?:\x07|\x1B\\)|\x1B[@-Z\\-_]/g

function extractDiffPath(section) {
  const gitMatch = section.match(/^diff --git a\/(.+?) b\/(.+?)(?:\r?\n|$)/)
  if (gitMatch) return gitMatch[2]
  const plusMatch = section.match(/^\+\+\+ (?:b\/)?(.+?)(?:\r?\n|$)/m)
  if (plusMatch && plusMatch[1] !== '/dev/null') return plusMatch[1]
  const minusMatch = section.match(/^--- (?:a\/)?(.+?)(?:\r?\n|$)/m)
  if (minusMatch && minusMatch[1] !== '/dev/null') return minusMatch[1]
  return 'unknown'
}

function scoreDiffSection(section, filePath) {
  if (LOW_SIGNAL_FILE_RE.test(filePath)) return 0
  if (/^(?:Binary files |GIT binary patch)/m.test(section)) return 0
  return 2
}

function truncateSectionPreservingHeaders(section, budget) {
  if (budget <= 0) return ''
  const marker = '\n... [hunk truncated]'
  if (section.length <= budget) return section
  const limit = Math.max(0, budget - marker.length)
  if (limit === 0) return ''

  const lines = section.split('\n')
  const out = []
  let used = 0
  for (const line of lines) {
    const add = (out.length ? 1 : 0) + line.length
    if (used + add > limit) break
    out.push(line)
    used += add
  }
  return out.length > 0 ? out.join('\n') + marker : section.slice(0, limit) + marker
}

/**
 * Compacts a unified git diff to fit within maxChars while prioritizing
 * high-signal source code hunks over lockfiles, minified/generated files, and binaries.
 */
export function compactDiff(diffText, maxChars = 40000) {
  if (typeof diffText !== 'string' || diffText.length === 0) return ''
  if (diffText.length <= maxChars) return diffText

  const parts = diffText.split(/(?=^diff --git )/m).filter((p) => p.length > 0)
  if (parts.length <= 1) {
    return truncateSectionPreservingHeaders(diffText, maxChars)
  }

  const sections = parts.map((text, index) => {
    const filePath = extractDiffPath(text)
    const priority = scoreDiffSection(text, filePath)
    return { index, filePath, priority, text }
  })

  // Sort highest priority first, preserving original order within same priority
  const ranked = [...sections].sort((a, b) => b.priority - a.priority || a.index - b.index)

  const kept = []
  const omitted = []
  // Reserve room for omitted-files summary footer
  const reserveFooter = Math.min(600, Math.floor(maxChars * 0.12))
  let remaining = Math.max(200, maxChars - reserveFooter)

  for (const sec of ranked) {
    const sep = kept.length > 0 ? 1 : 0
    if (sec.text.length + sep <= remaining) {
      kept.push(sec)
      remaining -= sec.text.length + sep
    } else if (sec.priority > 0 && remaining >= 240) {
      const clipped = truncateSectionPreservingHeaders(sec.text, remaining - sep)
      if (clipped) {
        kept.push({ ...sec, text: clipped })
        remaining -= clipped.length + sep
      } else {
        omitted.push(sec)
      }
    } else {
      omitted.push(sec)
    }
  }

  // Restore original file order among kept sections for readability
  kept.sort((a, b) => a.index - b.index)
  let result = kept.map((s) => s.text).join('\n')

  if (omitted.length > 0) {
    const listed = omitted
      .slice(0, 12)
      .map((s) => `${s.filePath} (${s.text.length} chars)`)
      .join(', ')
    const extra = omitted.length > 12 ? ` +${omitted.length - 12} more` : ''
    const footer = `\n\n[ACI compacted: omitted ${omitted.length} file(s): ${listed}${extra}]`
    if (result.length + footer.length <= maxChars) {
      result += footer
    } else {
      const trimTo = Math.max(0, maxChars - footer.length)
      result = result.slice(0, trimTo) + footer
    }
  }

  return result
}

/**
 * Strips ANSI escape sequences, collapses excessive blank lines,
 * and applies head+tail compaction if over maxChars.
 */
export function compactOutput(text, maxChars = 16000) {
  if (typeof text !== 'string' || text.length === 0) return ''
  const cleaned = text
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  if (cleaned.length <= maxChars) return cleaned

  const omittedEstimate = cleaned.length - maxChars
  const divider = `\n\n... [ACI compacted: omitted ~${omittedEstimate} chars] ...\n\n`
  const budget = Math.max(0, maxChars - divider.length)
  if (budget < 40) return cleaned.slice(0, maxChars)

  const headLen = Math.ceil(budget * 0.6)
  const tailLen = budget - headLen
  const actualOmitted = cleaned.length - headLen - tailLen
  const exactDivider = `\n\n... [ACI compacted: omitted ${actualOmitted} chars] ...\n\n`
  const exactBudget = Math.max(0, maxChars - exactDivider.length)
  const finalHead = Math.ceil(exactBudget * 0.6)
  const finalTail = exactBudget - finalHead

  return cleaned.slice(0, finalHead) + exactDivider + cleaned.slice(cleaned.length - finalTail)
}

function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  writeFileSync(tmpPath, JSON.stringify(data) + '\n', 'utf8')
  renameSync(tmpPath, filePath)
}

/**
 * Lightweight file-backed JSON cache in <dataDir>/cache/responses.json
 * with TTL expiration and LRU/oldest eviction.
 */
export class LocalResponseCache {
  constructor(dataDir = getDataDir(), { ttlMs = 300000, maxEntries = 100 } = {}) {
    this.dataDir = dataDir
    this.path = join(dataDir, 'cache', 'responses.json')
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 300000
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries > 0 ? maxEntries : 100
  }

  makeKey({ kind = '', tier = '', prompt = '', gitHash = '', authorVendor = '' } = {}) {
    const payload = JSON.stringify([kind, tier, prompt, gitHash, authorVendor])
    return createHash('sha256').update(payload).digest('hex')
  }

  _load() {
    try {
      if (existsSync(this.path)) {
        const parsed = JSON.parse(readFileSync(this.path, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
      }
    } catch {
      // start fresh on corrupt cache
    }
    return {}
  }

  _save(store) {
    try {
      atomicWriteJson(this.path, store)
    } catch {
      // non-fatal
    }
  }

  get(key, now = Date.now()) {
    const store = this._load()
    const entry = store[key]
    if (!entry) return null
    if (entry.expiresAt <= now) {
      delete store[key]
      this._save(store)
      return null
    }
    return entry.value
  }

  set(key, value, now = Date.now()) {
    const store = this._load()
    // Prune expired entries
    for (const [k, v] of Object.entries(store)) {
      if (!v || v.expiresAt <= now) delete store[k]
    }
    store[key] = { value, storedAt: now, expiresAt: now + this.ttlMs }

    const keys = Object.keys(store)
    if (keys.length > this.maxEntries) {
      keys.sort((a, b) => (store[a]?.storedAt || 0) - (store[b]?.storedAt || 0))
      const toRemove = keys.length - this.maxEntries
      for (let i = 0; i < toRemove; i++) {
        delete store[keys[i]]
      }
    }
    this._save(store)
  }
}
