import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'

const SEATBELT_BIN = '/usr/bin/sandbox-exec'
const SECURITY_BIN = '/usr/bin/security'
const KEYCHAIN_TIMEOUT_MS = 1500

let _bwrapChecked = false
let _bwrapPath = ''

const _secretCache = new Map()

function escapeSbplString(str) {
  return String(str)
    .replace(/[\r\n\0]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
}

function collectWritePaths(paths) {
  const seen = new Set()
  const out = []
  for (const raw of paths) {
    if (!raw || typeof raw !== 'string') continue
    const abs = resolve(raw)
    if (!seen.has(abs)) {
      seen.add(abs)
      out.push(abs)
    }
    try {
      if (existsSync(abs)) {
        const real = realpathSync(abs)
        if (real && !seen.has(real)) {
          seen.add(real)
          out.push(real)
        }
      }
    } catch {
      // Keep resolved path
    }
  }
  return out
}

export function buildSeatbeltProfile({
  cwd = '',
  writeMode = false,
  allowNetwork = true,
  extraWriteDirs = [],
} = {}) {
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
  ]

  const writeRules = [
    '  (subpath "/tmp")',
    '  (subpath "/private/tmp")',
    '  (literal "/dev/null")',
  ]

  const dirsToAllow = []
  if (writeMode && cwd) dirsToAllow.push(cwd)
  if (Array.isArray(extraWriteDirs)) {
    for (const dir of extraWriteDirs) {
      if (dir) dirsToAllow.push(dir)
    }
  }

  for (const dir of collectWritePaths(dirsToAllow)) {
    writeRules.push(`  (subpath "${escapeSbplString(dir)}")`)
  }

  lines.push('(allow file-write*')
  lines.push(...writeRules)
  lines.push(')')

  if (!allowNetwork) {
    lines.push('(deny network*)')
    lines.push('(allow network* (local ip "localhost:*"))')
    lines.push('(allow network* (remote ip "localhost:*"))')
  }

  return lines.join('\n')
}

function detectBwrap() {
  if (_bwrapChecked) return _bwrapPath
  _bwrapChecked = true
  for (const candidate of ['/usr/bin/bwrap', '/bin/bwrap']) {
    if (existsSync(candidate)) {
      _bwrapPath = candidate
      return _bwrapPath
    }
  }
  try {
    const out = execFileSync('which', ['bwrap'], {
      timeout: 1000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    _bwrapPath = out.split(/\r?\n/)[0] || ''
  } catch {
    _bwrapPath = ''
  }
  return _bwrapPath
}

export function wrapCommandWithSandbox(
  cmd,
  args = [],
  {
    cwd = '',
    writeMode = false,
    allowNetwork = true,
    sandboxMode = 'auto',
    platform = process.platform,
    extraWriteDirs = [],
  } = {},
) {
  const safeArgs = Array.isArray(args) ? [...args] : []

  if (sandboxMode === 'off') {
    return { cmd, args: safeArgs, sandboxed: false, engine: 'none' }
  }

  if (platform === 'darwin') {
    if (existsSync(SEATBELT_BIN)) {
      const profile = buildSeatbeltProfile({ cwd, writeMode, allowNetwork, extraWriteDirs })
      return {
        cmd: SEATBELT_BIN,
        args: ['-p', profile, cmd, ...safeArgs],
        sandboxed: true,
        engine: 'seatbelt',
      }
    }
  } else if (platform === 'linux') {
    const bwrap = detectBwrap()
    if (bwrap) {
      const bwrapArgs = [
        '--ro-bind', '/', '/',
        '--dev', '/dev',
        '--proc', '/proc',
        '--tmpfs', '/tmp',
      ]
      if (writeMode && cwd) {
        const absCwd = resolve(cwd)
        bwrapArgs.push('--bind', absCwd, absCwd)
      }
      if (Array.isArray(extraWriteDirs)) {
        for (const dir of extraWriteDirs) {
          if (dir && existsSync(dir)) {
            const absDir = resolve(dir)
            bwrapArgs.push('--bind', absDir, absDir)
          }
        }
      }
      if (!allowNetwork) {
        bwrapArgs.push('--unshare-net')
      }
      bwrapArgs.push('--', cmd, ...safeArgs)
      return {
        cmd: bwrap,
        args: bwrapArgs,
        sandboxed: true,
        engine: 'bwrap',
      }
    }
  }

  if (sandboxMode === 'required') {
    throw new Error(`OS sandbox required but unavailable on platform "${platform}"`)
  }

  return { cmd, args: safeArgs, sandboxed: false, engine: 'fallback' }
}

export function clearSecretCache() {
  _secretCache.clear()
}

export function resolveSecret(
  envName,
  {
    service = 'anvil-router',
    env = process.env,
    platform = process.platform,
    execSyncFn = execFileSync,
  } = {},
) {
  if (!envName || typeof envName !== 'string') return ''

  // 1) Environment variable takes priority (0ms)
  const fromEnv = env?.[envName]
  if (typeof fromEnv === 'string' && fromEnv.length > 0) {
    return fromEnv
  }

  // 2) In-RAM cache (never persisted to disk)
  const cacheKey = `${service}\0${envName}`
  if (_secretCache.has(cacheKey)) {
    return _secretCache.get(cacheKey)
  }

  // 3) OS keychain lookup fallback
  let value = ''
  try {
    if (platform === 'darwin') {
      const out = execSyncFn(
        SECURITY_BIN,
        ['find-generic-password', '-s', service, '-a', envName, '-w'],
        { timeout: KEYCHAIN_TIMEOUT_MS, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      )
      value = String(out || '').trim()
    } else if (platform === 'linux') {
      const out = execSyncFn(
        'secret-tool',
        ['lookup', 'service', service, 'account', envName],
        { timeout: KEYCHAIN_TIMEOUT_MS, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      )
      value = String(out || '').trim()
    }
  } catch {
    value = ''
  }

  _secretCache.set(cacheKey, value)
  return value
}
