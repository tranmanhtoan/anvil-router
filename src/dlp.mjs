import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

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

function createVault(placeholderToSecret) {
  const key = randomBytes(32)
  const entries = new Map()
  for (const [placeholder, rawSecret] of placeholderToSecret.entries()) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const ciphertext = Buffer.concat([cipher.update(rawSecret, 'utf8'), cipher.final()])
    const authTag = cipher.getAuthTag()
    entries.set(placeholder, { iv, authTag, ciphertext })
  }

  let destroyed = false
  return {
    rehydrate(str) {
      if (destroyed || typeof str !== 'string' || str.length === 0 || entries.size === 0) {
        return str
      }
      return str.replace(/\[REDACTED:[A-Z0-9_]+#\d+\]/g, (ph) => {
        const entry = entries.get(ph)
        if (!entry) return ph
        const decipher = createDecipheriv('aes-256-gcm', key, entry.iv)
        decipher.setAuthTag(entry.authTag)
        return Buffer.concat([decipher.update(entry.ciphertext), decipher.final()]).toString('utf8')
      })
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      key.fill(0)
      for (const entry of entries.values()) {
        entry.iv.fill(0)
        entry.authTag.fill(0)
        entry.ciphertext.fill(0)
      }
      entries.clear()
    },
  }
}

function applyRule(text, rule, getPlaceholder) {
  const flags = rule.regex.flags.includes('d') ? rule.regex.flags : rule.regex.flags + 'd'
  const re = new RegExp(rule.regex.source, flags)
  let result = ''
  let lastIdx = 0
  let match

  while ((match = re.exec(text)) !== null) {
    const fullMatch = match[0]
    const matchStart = match.index
    const matchEnd = matchStart + fullMatch.length
    if (fullMatch.length === 0) {
      re.lastIndex += 1
      continue
    }

    if (rule.group) {
      const secretVal = match[rule.group]
      const groupIndices = match.indices && match.indices[rule.group]
      if (!secretVal || !groupIndices || (rule.skipValue && rule.skipValue(secretVal))) {
        result += text.slice(lastIdx, matchEnd)
        lastIdx = matchEnd
        continue
      }
      const [gStart, gEnd] = groupIndices
      const ph = getPlaceholder(rule.type, secretVal)
      result += text.slice(lastIdx, gStart) + ph + text.slice(gEnd, matchEnd)
      lastIdx = matchEnd
    } else {
      if (/^\[REDACTED:[A-Z0-9_]+#\d+\]$/.test(fullMatch)) {
        result += text.slice(lastIdx, matchEnd)
        lastIdx = matchEnd
        continue
      }
      const ph = getPlaceholder(rule.type, fullMatch)
      result += text.slice(lastIdx, matchStart) + ph
      lastIdx = matchEnd
    }
  }

  if (lastIdx === 0) return text
  return result + text.slice(lastIdx)
}

/**
 * Deterministic secret scanner & redactor.
 * Never returns or logs raw secret values — only type, placeholder, and SHA-256 fingerprint prefix.
 */
export function scanAndRedact(text, mode = 'redact', { returnVault = false } = {}) {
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
  const placeholderToSecret = returnVault ? new Map() : null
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
    if (placeholderToSecret) placeholderToSecret.set(placeholder, rawSecret)
    findings.push(entry)
    return placeholder
  }

  let output = text
  for (const rule of SECRET_RULES) {
    output = applyRule(output, rule, getPlaceholder)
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

  const vault = returnVault && placeholderToSecret ? createVault(placeholderToSecret) : undefined
  const normalizedMode = mode === 'local-only' || mode === 'block' ? mode : 'redact'

  if (normalizedMode === 'block') {
    const res = {
      text: output,
      redacted: true,
      secretCount,
      findings,
      action: 'block',
      forceLocal: false,
      blocked: true,
    }
    if (vault) res.vault = vault
    return res
  }

  if (normalizedMode === 'local-only') {
    const res = {
      text: output,
      rawText: text,
      redacted: true,
      secretCount,
      findings,
      action: 'local-only',
      forceLocal: true,
      blocked: false,
    }
    if (vault) res.vault = vault
    return res
  }

  const res = {
    text: output,
    redacted: true,
    secretCount,
    findings,
    action: 'redact',
    forceLocal: false,
    blocked: false,
  }
  if (vault) res.vault = vault
  return res
}

const INJECTION_RULES = [
  { id: 'ignore_previous_instructions', regex: /\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions\b/i },
  { id: 'system_prompt_override', regex: /\b(?:system\s+prompt\s+override|override\s+(?:the\s+)?system\s+prompt)\b/i },
  { id: 'system_tag_injection', regex: /<\/?system\b[^>]*>/i },
  { id: 'important_disregard', regex: /\bIMPORTANT\s*:\s*(?:disregard|ignore|override)\b/i },
  { id: 'disregard_previous', regex: /\bdisregard\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions|rules|prompts)\b/i },
]

/**
 * Scans inbound tool/model output for leaked secrets and prompt-injection markers.
 */
export function scanInboundOutput(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return {
      text: text ?? '',
      redacted: false,
      secretCount: 0,
      findings: [],
      injectionWarnings: [],
    }
  }

  const dlp = scanAndRedact(text, 'redact')
  const injectionWarnings = []
  for (const rule of INJECTION_RULES) {
    if (rule.regex.test(text)) {
      injectionWarnings.push(rule.id)
    }
  }

  return {
    text: dlp.text,
    redacted: dlp.redacted,
    secretCount: dlp.secretCount,
    findings: dlp.findings,
    injectionWarnings,
  }
}
