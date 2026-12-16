// Health, Probation & Track-Record state machine ported from Anvil (core-broker/src/team/health.rs).
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDataDir, getDataDir } from './config.mjs'
import { FailureClass } from './classify.mjs'

const TRANSIENT_THRESHOLD = 3
const BASE_BACKOFF_MS = {
  [FailureClass.Quota]: 10 * 60 * 1000,
  [FailureClass.RateLimited]: 3 * 60 * 1000,
  [FailureClass.AuthRequired]: 15 * 60 * 1000,
  [FailureClass.Transient]: 2 * 60 * 1000,
}
const MAX_BACKOFF_MS = 60 * 60 * 1000

function defaultEntry() {
  return {
    state: 'healthy', // 'healthy' | 'down' | 'probation'
    consecutiveTransient: 0,
    downUntil: 0,
    backoffMs: 0,
    lastFailureClass: null,
    lastFailureAt: 0,
    successes: 0,
    failures: 0,
  }
}

export class HealthStore {
  constructor(dataDir = getDataDir()) {
    this.dataDir = dataDir
    this.path = join(dataDir, 'health.json')
    this.data = this._load()
  }

  _load() {
    try {
      if (existsSync(this.path)) {
        const parsed = JSON.parse(readFileSync(this.path, 'utf8'))
        if (parsed && typeof parsed === 'object') return parsed
      }
    } catch {
      // start fresh
    }
    return {}
  }

  _save() {
    try {
      ensureDataDir(this.dataDir)
      writeFileSync(this.path, JSON.stringify(this.data, null, 2) + '\n', 'utf8')
    } catch {
      // non-fatal
    }
  }

  _get(id) {
    if (!this.data[id]) this.data[id] = defaultEntry()
    return this.data[id]
  }

  /**
   * Computes live state (deriving 'probation' once downUntil expires).
   */
  getState(id, now = Date.now()) {
    const e = this._get(id)
    if (e.state === 'down' && e.downUntil > 0 && now >= e.downUntil) {
      return { ...e, state: 'probation' }
    }
    return { ...e }
  }

  isAvailable(id, now = Date.now()) {
    const s = this.getState(id, now)
    return s.state !== 'down'
  }

  recordSuccess(id, now = Date.now()) {
    const e = this._get(id)
    e.state = 'healthy'
    e.consecutiveTransient = 0
    e.downUntil = 0
    e.backoffMs = 0
    e.successes += 1
    e.lastSuccessAt = now
    this._save()
    return { ...e }
  }

  recordFailure(id, failureClass, now = Date.now(), resetAt = 0) {
    // UserError never penalizes backend health (Anvil AC 3)
    if (failureClass === FailureClass.UserError) {
      return this.getState(id, now)
    }
    const e = this._get(id)
    const live = this.getState(id, now)
    e.failures += 1
    e.lastFailureClass = failureClass
    e.lastFailureAt = now

    const immediateDown =
      failureClass === FailureClass.Quota ||
      failureClass === FailureClass.RateLimited ||
      failureClass === FailureClass.AuthRequired

    if (immediateDown) {
      const base = BASE_BACKOFF_MS[failureClass] || 3 * 60 * 1000
      const nextBackoff = live.state === 'probation' ? Math.min(Math.max(e.backoffMs * 2, base), MAX_BACKOFF_MS) : base
      e.state = 'down'
      e.backoffMs = nextBackoff
      e.downUntil = resetAt > now ? resetAt : now + nextBackoff
      e.consecutiveTransient = 0
    } else {
      // Transient
      if (live.state === 'probation') {
        const nextBackoff = Math.min(Math.max(e.backoffMs * 2, BASE_BACKOFF_MS[FailureClass.Transient]), MAX_BACKOFF_MS)
        e.state = 'down'
        e.backoffMs = nextBackoff
        e.downUntil = now + nextBackoff
      } else {
        e.consecutiveTransient += 1
        if (e.consecutiveTransient >= TRANSIENT_THRESHOLD) {
          e.state = 'down'
          e.backoffMs = BASE_BACKOFF_MS[FailureClass.Transient]
          e.downUntil = now + e.backoffMs
        }
      }
    }

    this._save()
    return { ...e }
  }

  /**
   * Success rate with Laplace smoothing so untested backends start neutral (0.5).
   */
  successRate(id) {
    const e = this._get(id)
    return (e.successes + 1) / (e.successes + e.failures + 2)
  }

  reset(id) {
    if (id) {
      delete this.data[id]
    } else {
      this.data = {}
    }
    this._save()
  }

  snapshot(ids, now = Date.now()) {
    const out = {}
    for (const id of ids) {
      const s = this.getState(id, now)
      out[id] = {
        state: s.state,
        downForSec: s.state === 'down' ? Math.max(0, Math.ceil((s.downUntil - now) / 1000)) : 0,
        successes: s.successes,
        failures: s.failures,
        successRate: Number(this.successRate(id).toFixed(2)),
        lastFailureClass: s.lastFailureClass,
      }
    }
    return out
  }
}
