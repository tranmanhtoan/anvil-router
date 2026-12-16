import { createHash } from 'node:crypto'

// Ordered from most-specific multi-line / prefixed tokens to generic key=value assignments.
const SECRET_RULES = [
  {
    type: 'PRIVATE_KEY',
    regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
  },
  {
    type: 'ANTHROPIC_KEY',
    regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    type: 'OPENAI_KEY',
    regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    type: 'GITHUB_TOKEN',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
  },
  {
    type: 'AWS_ACCESS_KEY',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    type: 'GOOGLE_API_KEY',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    type: 'STRIPE_KEY',
    regex: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
  },
  {
    type: 'SLACK_TOKEN',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  },
  {
    type: 'JWT',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    type: 'DB_URL_SECRET',
    regex: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^:\s/]+:([^@\s/]+)@[^\s'"]+/gi,
    group: 1,
  },
  {
    type: 'AUTH_HEADER',
    regex: /\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)([A-Za-z0-9._~+/=-]{12,})/gi,
    group: 2,
  },
  {
    type: 'ENV_SECRET',
    regex: /(?:^|[\r\n])([ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:API_KEY|SECRET|PASSWORD|PASSWD|TOKEN|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET|DATABASE_URL|WEBHOOK_SECRET)[A-Z0-9_]*[ \t]*[:=][ \t]*)(['"]?)([^\r\n'"#]{6,})\2/gim,
    group: 3,
    skipValue: (val) =>
      /^\[REDACTED:/.test(val.trim()) ||
      /^(?:your[_-]|changeme|example|placeholder|dummy|xxx+|\*+|\$\{?[A-Z0-9_]+\}?|process\.env\.)/i.test(val.trim()),
  },
]

function fingerprint(secret) {
  return createHash('sha256').update(secret).digest('hex').slice(0, 8)
}

/**
 * Deterministic secret scanner & redactor.
 * Never returns or logs raw secret values — only type, placeholder, and SHA-256 fingerprint prefix.
 */
export function scanAndRedact(text, mode = 'redact') {
  if (typeof text !== 'string' || text.length === 0) {
    return {
      text: text ?? '',
      redacted: false,
      secretCount: 0,
      findings: [],
      action: 'allow',
      forceLocal: false,
      blocked: false,
    }
  }

  const seen = new Map() // rawSecret -> { type, placeholder, fingerprint }
  const counters = new Map() // type -> count
  const findings = []

  const getPlaceholder = (type, rawSecret) => {
    const existing = seen.get(rawSecret)
    if (existing) return existing.placeholder
    const n = (counters.get(type) || 0) + 1
    counters.set(type, n)
    const placeholder = `[REDACTED:${type}#${n}]`
    const entry = { type, placeholder, fingerprint: fingerprint(rawSecret) }
    seen.set(rawSecret, entry)
    findings.push(entry)
    return placeholder
  }

  let output = text
  for (const rule of SECRET_RULES) {
    output = output.replace(rule.regex, (...args) => {
      const fullMatch = args[0]
      if (rule.group) {
        const secretVal = args[rule.group]
        if (!secretVal || (rule.skipValue && rule.skipValue(secretVal))) {
          return fullMatch
        }
        const ph = getPlaceholder(rule.type, secretVal)
        return fullMatch.replace(secretVal, ph)
      }
      if (/^\[REDACTED:[A-Z0-9_]+#\d+\]$/.test(fullMatch)) return fullMatch
      return getPlaceholder(rule.type, fullMatch)
    })
  }

  const secretCount = findings.length
  if (secretCount === 0) {
    return {
      text: output,
      redacted: false,
      secretCount: 0,
      findings: [],
      action: 'allow',
      forceLocal: false,
      blocked: false,
    }
  }

  const normalizedMode = mode === 'local-only' || mode === 'block' ? mode : 'redact'
  if (normalizedMode === 'block') {
    return {
      text: output,
      redacted: true,
      secretCount,
      findings,
      action: 'block',
      forceLocal: false,
      blocked: true,
    }
  }

  if (normalizedMode === 'local-only') {
    return {
      // Keep original text ONLY when strictly routed to Local LLM?
      // Even safer: redact by default or allow local raw; we redact so nothing leaks to local logs either.
      text: output,
      redacted: true,
      secretCount,
      findings,
      action: 'local-only',
      forceLocal: true,
      blocked: false,
    }
  }

  return {
    text: output,
    redacted: true,
    secretCount,
    findings,
    action: 'redact',
    forceLocal: false,
    blocked: false,
  }
}
