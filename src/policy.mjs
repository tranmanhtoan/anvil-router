// Repo Policy-as-Code (.anvil-policy.json), Review Rubric Discovery,
// and Hook Integrity Trust Store (~/.anvil-router/trusted-hooks.json).
// Zero external dependencies; designed for <3ms synchronous evaluation.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { atomicWriteFileSync, getDataDir, normForCompare } from './config.mjs'

const POLICY_FILENAME = '.anvil-policy.json'
const RUBRIC_FILES = ['.cursor/BUGBOT.md', 'BUGBOT.md', '.anvil-review.md']
const MAX_RUBRIC_CHARS = 4000
const REPO_HOOK_FILES = ['.anvil-hooks.json', '.cursor/hooks.json', '.claude/hooks.json']
const TRUST_STORE_FILENAME = 'trusted-hooks.json'

function normalizeRelPath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '')
}

function globToRegex(pattern) {
  const norm = normalizeRelPath(pattern)
  let re = '^'
  let i = 0
  while (i < norm.length) {
    const ch = norm[i]
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 3
        } else {
          re += '.*'
          i += 2
        }
      } else {
        re += '[^/]*'
        i += 1
      }
    } else if (ch === '?') {
      re += '[^/]'
      i += 1
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
      i += 1
    }
  }
  re += '$'
  return new RegExp(re)
}

export function matchGlob(relPath, pattern) {
  if (typeof relPath !== 'string' || typeof pattern !== 'string') return false
  const normPath = normalizeRelPath(relPath)
  const normPat = normalizeRelPath(pattern)
  if (!normPath || !normPat) return false
  return globToRegex(normPat).test(normPath)
}

function toStringList(value) {
  if (!Array.isArray(value)) return []
  return value
    .filter((item) => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim())
}

export function loadRepoPolicy(cwd) {
  const empty = {
    exists: false,
    path: '',
    denyPaths: [],
    localOnlyPaths: [],
    denyCommands: [],
    requireReviewPaths: [],
  }
  if (!cwd || typeof cwd !== 'string') return empty
  const policyPath = join(resolve(cwd), POLICY_FILENAME)
  empty.path = policyPath
  if (!existsSync(policyPath)) return empty

  try {
    const raw = JSON.parse(readFileSync(policyPath, 'utf8').replace(/^\uFEFF/, ''))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty
    // Tighten-only fields: repo policy can only add restrictions, never weaken global safety.
    return {
      exists: true,
      path: policyPath,
      denyPaths: toStringList(raw.denyPaths),
      localOnlyPaths: toStringList(raw.localOnlyPaths),
      denyCommands: toStringList(raw.denyCommands),
      requireReviewPaths: toStringList(raw.requireReviewPaths),
    }
  } catch {
    return empty
  }
}

export function evaluatePathPolicy(policy, targetPath, cwd) {
  const result = { denied: false, reason: '', forceLocal: false, requireReview: false }
  if (!policy || typeof targetPath !== 'string' || !targetPath.trim()) return result

  let rel = targetPath.trim()
  if (cwd && typeof cwd === 'string') {
    const root = resolve(cwd)
    const absTarget = resolve(root, rel)
    rel = relative(root, absTarget)
  }
  const normRel = normalizeRelPath(rel)
  if (!normRel) return result

  for (const pat of policy.denyPaths || []) {
    if (matchGlob(normRel, pat)) {
      result.denied = true
      result.reason = `Blocked by repo policy (.anvil-policy.json): path "${normRel}" matches denyPaths pattern "${pat}".`
      break
    }
  }

  for (const pat of policy.localOnlyPaths || []) {
    if (matchGlob(normRel, pat)) {
      result.forceLocal = true
      break
    }
  }

  for (const pat of policy.requireReviewPaths || []) {
    if (matchGlob(normRel, pat)) {
      result.requireReview = true
      break
    }
  }

  return result
}

function matchesCommandPattern(cmd, pattern) {
  if (cmd.toLowerCase().includes(pattern.toLowerCase())) return true
  try {
    const slashMatch = /^\/(.+)\/([gimsuy]*)$/.exec(pattern)
    const re = slashMatch ? new RegExp(slashMatch[1], slashMatch[2]) : new RegExp(pattern, 'i')
    return re.test(cmd)
  } catch {
    return false
  }
}

export function evaluateCommandPolicy(policy, cmd) {
  if (!policy || !Array.isArray(policy.denyCommands) || policy.denyCommands.length === 0) {
    return { denied: false, reason: '' }
  }
  if (typeof cmd !== 'string' || !cmd.trim()) {
    return { denied: false, reason: '' }
  }

  for (const pat of policy.denyCommands) {
    if (matchesCommandPattern(cmd, pat)) {
      return {
        denied: true,
        reason: `Blocked by repo policy (.anvil-policy.json): command matches denyCommands pattern "${pat}".`,
      }
    }
  }
  return { denied: false, reason: '' }
}

export function evaluateDiffPolicy(policy, diffText) {
  const result = { forceLocal: false, requireReview: false, matchedFiles: [] }
  if (!policy || typeof diffText !== 'string' || !diffText) return result

  const localOnly = policy.localOnlyPaths || []
  const requireReview = policy.requireReviewPaths || []
  if (localOnly.length === 0 && requireReview.length === 0) return result

  const seenPaths = new Set()
  const matchedSet = new Set()
  const headerRe = /^diff --git a\/(.+?) b\/(.+)$/gm
  let match
  while ((match = headerRe.exec(diffText)) !== null) {
    const candidates = [match[2], match[1]]
    for (const rawPath of candidates) {
      const cleaned = normalizeRelPath(rawPath.replace(/^"|"$/g, ''))
      if (!cleaned || cleaned === '/dev/null' || cleaned === 'dev/null' || seenPaths.has(cleaned)) continue
      seenPaths.add(cleaned)

      let hit = false
      for (const pat of localOnly) {
        if (matchGlob(cleaned, pat)) {
          result.forceLocal = true
          hit = true
          break
        }
      }
      for (const pat of requireReview) {
        if (matchGlob(cleaned, pat)) {
          result.requireReview = true
          hit = true
          break
        }
      }
      if (hit && !matchedSet.has(cleaned)) {
        matchedSet.add(cleaned)
        result.matchedFiles.push(cleaned)
      }
    }
  }

  return result
}

export function loadRepoReviewRubric(cwd) {
  if (!cwd || typeof cwd !== 'string') return null
  const root = resolve(cwd)
  for (const rel of RUBRIC_FILES) {
    const fullPath = join(root, rel)
    if (existsSync(fullPath)) {
      try {
        const raw = readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, '')
        return {
          source: rel,
          content: raw.slice(0, MAX_RUBRIC_CHARS),
        }
      } catch {
        // try next rubric candidate
      }
    }
  }
  return null
}

function readTrustStore(dataDir) {
  const storePath = join(dataDir, TRUST_STORE_FILENAME)
  if (!existsSync(storePath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(storePath, 'utf8').replace(/^\uFEFF/, ''))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function inspectRepoHooks(cwd, dataDir = getDataDir()) {
  if (!cwd || typeof cwd !== 'string') {
    return { hasHooks: false, trusted: true, hash: '', files: [] }
  }
  const root = resolve(cwd)
  const files = REPO_HOOK_FILES.filter((rel) => existsSync(join(root, rel))).sort()
  if (files.length === 0) {
    return { hasHooks: false, trusted: true, hash: '', files: [] }
  }

  const hasher = createHash('sha256')
  for (const rel of files) {
    const content = readFileSync(join(root, rel), 'utf8')
    hasher.update(rel)
    hasher.update('\0')
    hasher.update(content)
    hasher.update('\0')
  }
  const hash = hasher.digest('hex')

  const key = normForCompare(root)
  const store = readTrustStore(dataDir)
  const entry = store[key]
  const prevHash = typeof entry === 'string' ? entry : (entry && typeof entry.hash === 'string' ? entry.hash : '')
  const trusted = Boolean(prevHash && prevHash === hash)
  const changed = Boolean(prevHash && prevHash !== hash)

  return { hasHooks: true, trusted, changed, hash, files }
}

export function trustRepoHooks(cwd, dataDir = getDataDir()) {
  const root = resolve(String(cwd))
  const key = normForCompare(root)
  const info = inspectRepoHooks(root, dataDir)
  const store = readTrustStore(dataDir)
  store[key] = {
    hash: info.hash,
    files: info.files,
    trustedAt: new Date().toISOString(),
  }
  const storePath = join(dataDir, TRUST_STORE_FILENAME)
  atomicWriteFileSync(storePath, JSON.stringify(store, null, 2) + '\n')
  return { trusted: true, cwd: key, hash: info.hash, files: info.files }
}
