import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, normalize, resolve, sep } from 'node:path'
import { getDataDir } from './config.mjs'

const IS_WIN = process.platform === 'win32'

function normPath(p, baseDir = '') {
  const raw = String(p)
  const abs = baseDir ? resolve(baseDir, raw) : resolve(raw)
  let canonical = abs
  let cursor = abs
  const suffix = []
  while (cursor && !existsSync(cursor)) {
    const parent = dirname(cursor)
    if (parent === cursor) break
    suffix.unshift(cursor.slice(parent.length).replace(/^[\\/]+/, ''))
    cursor = parent
  }
  if (cursor && existsSync(cursor)) {
    try {
      const real = realpathSync(cursor)
      canonical = suffix.length > 0 ? join(real, ...suffix) : real
    } catch {
      canonical = abs
    }
  }
  const normalized = normalize(canonical).replace(/[\\/]+$/, '')
  return IS_WIN ? normalized.toLowerCase() : normalized
}

export function touchesDataDir(candidatePath, dataDir = getDataDir(), workspacePath = '') {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false
  const expanded = candidatePath.trim().replace(/^~(?=[\\/]|$)/, homedir())
  const target = normPath(expanded, workspacePath)
  const root = normPath(dataDir)
  return target === root || target.startsWith(root + sep)
}

export function shellTouchesDataDir(cmd, dataDir = getDataDir()) {
  if (typeof cmd !== 'string' || !cmd.trim()) return false
  const lower = cmd.toLowerCase()
  const rawRoot = normalize(resolve(String(dataDir))).replace(/[\\/]+$/, '').toLowerCase()
  const canonicalRoot = normPath(dataDir).toLowerCase()
  if (!lower.includes('.anvil-router') && !lower.includes(rawRoot) && !lower.includes(canonicalRoot)) return false
  return /(?:>>?|\b(?:rm|mv|cp|echo|printf|tee|sed\s+-i|perl\s+-i|writefilesync|unlinksync|chmod|del|remove-item|set-content)\b)/i.test(cmd)
}
