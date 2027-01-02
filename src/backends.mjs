import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { resolveSecret, wrapCommandWithSandbox } from './sandbox.mjs'

const EXTRA_PATHS = [
  join(homedir(), '.local', 'bin'),
  join(homedir(), '.opencode', 'bin'),
  join(homedir(), '.npm-global', 'bin'),
  join(homedir(), '.bun', 'bin'),
  join(homedir(), '.lmstudio', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
]

export function augmentedEnv(baseEnv = process.env) {
  const current = baseEnv.PATH || ''
  const parts = current.split(delimiter).filter(Boolean)
  for (const dir of EXTRA_PATHS) {
    if (existsSync(dir) && !parts.includes(dir)) parts.push(dir)
  }
  return { ...baseEnv, PATH: parts.join(delimiter) }
}

const MAX_STREAM_BYTES = 2 * 1024 * 1024 // 2MB cap per stream

export function parseRetryAfter(headerVal, now = Date.now()) {
  if (headerVal === null || headerVal === undefined) return 0
  const raw = String(headerVal).trim()
  if (!raw) return 0
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const secs = Number(raw)
    return Number.isFinite(secs) && secs > 0 ? now + Math.ceil(secs * 1000) : 0
  }
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) && parsed > now ? parsed : 0
}

export function spawnWithStdin(cmd, args, { cwd, stdinText, timeoutMs = 120000, env = augmentedEnv() } = {}) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let stdoutTruncated = false
    let stderrTruncated = false
    let settled = false
    let killTimer = null
    let child
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      settled = true
      resolve({ ok: false, code: 127, signal: null, stdout, stderr: err instanceof Error ? err.message : String(err) })
      return
    }

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGTERM')
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {}
      }, 2000)
      killTimer.unref?.()
      resolve({ ok: false, code: 124, signal: 'SIGTERM', stdout, stderr: (stderr + '\nTimed out').trim() })
    }, timeoutMs)

    child.stdout.on('data', (chunk) => {
      if (stdoutTruncated) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      if (stdoutBytes + buf.length > MAX_STREAM_BYTES) {
        const remain = MAX_STREAM_BYTES - stdoutBytes
        if (remain > 0) stdout += buf.subarray(0, remain).toString('utf8')
        stdout += '\n[stdout truncated at 2MB]'
        stdoutBytes = MAX_STREAM_BYTES
        stdoutTruncated = true
      } else {
        stdout += buf.toString('utf8')
        stdoutBytes += buf.length
      }
    })
    child.stderr.on('data', (chunk) => {
      if (stderrTruncated) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      if (stderrBytes + buf.length > MAX_STREAM_BYTES) {
        const remain = MAX_STREAM_BYTES - stderrBytes
        if (remain > 0) stderr += buf.subarray(0, remain).toString('utf8')
        stderr += '\n[stderr truncated at 2MB]'
        stderrBytes = MAX_STREAM_BYTES
        stderrTruncated = true
      } else {
        stderr += buf.toString('utf8')
        stderrBytes += buf.length
      }
    })
    child.on('exit', () => {
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
    })
    child.on('error', (err) => {
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, code: 127, signal: null, stdout, stderr: err.message })
    })
    child.on('close', (code, signal) => {
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: code === 0, code: code ?? 1, signal, stdout, stderr })
    })

    if (stdinText !== undefined && stdinText !== null) {
      child.stdin.write(stdinText)
    }
    child.stdin.end()
  })
}

export async function probeLocalServer(localCfg = {}, { timeoutMs = 450 } = {}) {
  const urls = localCfg.baseUrl ? [localCfg.baseUrl] : (localCfg.probeUrls || [
    'http://127.0.0.1:1234/v1',
    'http://127.0.0.1:11434/v1',
    'http://127.0.0.1:8000/v1',
    'http://127.0.0.1:8080/v1',
  ])

  const probeOne = async (rawUrl) => {
    const baseUrl = rawUrl.replace(/\/+$/, '')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(`${baseUrl}/models`, { signal: controller.signal })
      if (!res.ok) return null
      const json = await res.json()
      const models = Array.isArray(json?.data) ? json.data.map((m) => m.id).filter(Boolean) : []
      const model = localCfg.model || models[0] || ''
      if (model) {
        return { available: true, baseUrl, model, models }
      }
      return null
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  const results = await Promise.all(urls.map((u) => probeOne(u)))
  const hit = results.find((r) => r && r.available)
  if (hit) return hit
  return { available: false, baseUrl: localCfg.baseUrl || '', model: localCfg.model || '', models: [] }
}

async function runOpenAiCompatible({ baseUrl, apiKey, model, prompt, systemPrompt, timeoutMs = 120000 }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const headers = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  const messages = []
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt })
  messages.push({ role: 'user', content: prompt })

  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, messages, temperature: 0.2 }),
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) {
      const resetAt = parseRetryAfter(res.headers?.get?.('retry-after'))
      return { ok: false, code: res.status, output: '', error: `HTTP ${res.status}: ${text.slice(0, 500)}`, resetAt }
    }
    const data = JSON.parse(text)
    const content = data?.choices?.[0]?.message?.content ?? ''
    const usage = data?.usage
      ? {
          input: data.usage.prompt_tokens || 0,
          output: data.usage.completion_tokens || 0,
          cached: data.usage.prompt_tokens_details?.cached_tokens || 0,
        }
      : null
    return { ok: true, code: 0, output: String(content).trim(), error: '', model, usage }
  } catch (err) {
    return { ok: false, code: 1, output: '', error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

async function runAnthropicApi({ baseUrl, apiKey, model, prompt, systemPrompt, timeoutMs = 120000 }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 4096,
        ...(systemPrompt ? { system: systemPrompt } : {}),
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) {
      const resetAt = parseRetryAfter(res.headers?.get?.('retry-after'))
      return { ok: false, code: res.status, output: '', error: `HTTP ${res.status}: ${text.slice(0, 500)}`, resetAt }
    }
    const data = JSON.parse(text)
    const content = Array.isArray(data?.content)
      ? data.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
      : ''
    const usage = data?.usage
      ? {
          input: data.usage.input_tokens || 0,
          output: data.usage.output_tokens || 0,
          cached: data.usage.cache_read_input_tokens || 0,
        }
      : null
    return { ok: true, code: 0, output: content.trim(), error: '', model, usage }
  } catch (err) {
    return { ok: false, code: 1, output: '', error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

const BLOCKED_OVERRIDE_ENV_RE = /^(?:PATH|LD_.*|DYLD_.*|NODE_OPTIONS|BASH_ENV|ENV|IFS|SHELLOPTS|PYTHONPATH|PYTHONSTARTUP|RUBYOPT|PERL5OPT)$/i

function mergeBackendEnv(extraEnv) {
  const base = augmentedEnv()
  if (!extraEnv || typeof extraEnv !== 'object' || Array.isArray(extraEnv)) return base
  const out = { ...base }
  for (const [k, v] of Object.entries(extraEnv)) {
    if (
      typeof k === 'string' &&
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) &&
      !BLOCKED_OVERRIDE_ENV_RE.test(k) &&
      typeof v === 'string'
    ) {
      out[k] = v
    }
  }
  return out
}

function collectProfileWriteDirs(extraEnv, defaults = []) {
  const dirs = [...defaults]
  if (extraEnv && typeof extraEnv === 'object') {
    for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GEMINI_CLI_HOME']) {
      if (typeof extraEnv[key] === 'string' && extraEnv[key].trim()) {
        dirs.push(extraEnv[key].trim())
      }
    }
  }
  return [...new Set(dirs)].filter((d) => d && existsSync(d))
}

export async function executeBackend(backendId, backendCfg, { prompt, systemPrompt, tier = 'medium', cwd, writeMode = false, timeoutMs = 120000, sandboxMode = 'auto' }) {
  const fullPrompt = systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt
  const tierModel = backendCfg?.models?.[tier] || backendCfg?.model || ''
  const cliEnv = mergeBackendEnv(backendCfg?.env)

  if (backendId === 'codex') {
    const args = ['exec', '--skip-git-repo-check', '--config', 'approval_policy="never"', '-s', writeMode ? 'workspace-write' : 'read-only']
    if (tierModel) args.push('-m', tierModel)
    args.push('-')
    const extraWriteDirs = collectProfileWriteDirs(backendCfg?.env, [join(homedir(), '.codex')])
    const wrapped = wrapCommandWithSandbox(backendCfg.command || 'codex', args, {
      cwd,
      writeMode,
      allowNetwork: true,
      sandboxMode,
      extraWriteDirs,
    })
    const res = await spawnWithStdin(wrapped.cmd, wrapped.args, {
      cwd,
      stdinText: fullPrompt,
      timeoutMs,
      env: cliEnv,
    })
    return {
      ok: res.ok,
      code: res.code,
      signal: res.signal,
      output: res.stdout.trim(),
      error: res.ok ? '' : (res.stderr.trim() || res.stdout.trim() || `codex exited with code ${res.code}`),
      model: tierModel || 'codex-default',
      usage: null,
    }
  }

  if (backendId === 'claude') {
    const args = ['-p', '--output-format', 'text']
    if (tierModel) args.push('--model', tierModel)
    if (!writeMode) {
      args.push('--permission-mode', 'plan')
    }
    const extraWriteDirs = collectProfileWriteDirs(backendCfg?.env, [join(homedir(), '.claude')])
    const wrapped = wrapCommandWithSandbox(backendCfg.command || 'claude', args, {
      cwd,
      writeMode,
      allowNetwork: true,
      sandboxMode,
      extraWriteDirs,
    })
    const res = await spawnWithStdin(wrapped.cmd, wrapped.args, {
      cwd,
      stdinText: fullPrompt,
      timeoutMs,
      env: cliEnv,
    })
    return {
      ok: res.ok,
      code: res.code,
      signal: res.signal,
      output: res.stdout.trim(),
      error: res.ok ? '' : (res.stderr.trim() || res.stdout.trim() || `claude exited with code ${res.code}`),
      model: tierModel || 'claude-default',
      usage: null,
    }
  }

  if (backendId === 'opencode') {
    const args = ['run']
    if (tierModel) args.push('-m', tierModel)
    if (writeMode) args.push('--auto')
    const opencodeWriteDirs = collectProfileWriteDirs(backendCfg?.env, [
      join(homedir(), '.local', 'share', 'opencode'),
      join(homedir(), '.local', 'state', 'opencode'),
      join(homedir(), '.config', 'opencode'),
      join(homedir(), '.cache', 'opencode'),
    ])
    const wrapped = wrapCommandWithSandbox(backendCfg.command || 'opencode', args, {
      cwd,
      writeMode,
      allowNetwork: true,
      sandboxMode,
      extraWriteDirs: opencodeWriteDirs,
    })
    const res = await spawnWithStdin(wrapped.cmd, wrapped.args, {
      cwd,
      stdinText: fullPrompt,
      timeoutMs,
      env: cliEnv,
    })
    return {
      ok: res.ok,
      code: res.code,
      signal: res.signal,
      output: res.stdout.trim(),
      error: res.ok ? '' : (res.stderr.trim() || res.stdout.trim() || `opencode exited with code ${res.code}`),
      model: tierModel || 'opencode-default',
      usage: null,
    }
  }

  if (backendId === 'openai') {
    const apiKeyEnv = backendCfg.apiKeyEnv || 'OPENAI_API_KEY'
    const apiKey = resolveSecret(apiKeyEnv)
    if (!apiKey) {
      return { ok: false, code: 401, output: '', error: `Missing ${apiKeyEnv} (HTTP 401)` }
    }
    return runOpenAiCompatible({
      baseUrl: backendCfg.baseUrl || 'https://api.openai.com/v1',
      apiKey,
      model: tierModel || 'gpt-4o-mini',
      prompt,
      systemPrompt,
      timeoutMs,
    })
  }

  if (backendId === 'anthropic') {
    const apiKeyEnv = backendCfg.apiKeyEnv || 'ANTHROPIC_API_KEY'
    const apiKey = resolveSecret(apiKeyEnv)
    if (!apiKey) {
      return { ok: false, code: 401, output: '', error: `Missing ${apiKeyEnv} (HTTP 401)` }
    }
    return runAnthropicApi({
      baseUrl: backendCfg.baseUrl || 'https://api.anthropic.com/v1',
      apiKey,
      model: tierModel || 'claude-3-5-haiku-latest',
      prompt,
      systemPrompt,
      timeoutMs,
    })
  }

  if (backendId === 'local') {
    const probed = await probeLocalServer(backendCfg)
    if (!probed.available) {
      return {
        ok: false,
        code: 1,
        output: '',
        error: 'No Local LLM server detected (probed LM Studio :1234, Ollama :11434, vLLM :8000, oMLX :8080)',
      }
    }
    return runOpenAiCompatible({
      baseUrl: probed.baseUrl,
      apiKey: 'local',
      model: probed.model,
      prompt,
      systemPrompt,
      timeoutMs,
    })
  }

  if (backendCfg?.kind === 'openai-compatible') {
    const apiKey = backendCfg.apiKeyEnv ? resolveSecret(backendCfg.apiKeyEnv) : ''
    if (backendCfg.apiKeyEnv && !apiKey) {
      return { ok: false, code: 401, output: '', error: `Missing ${backendCfg.apiKeyEnv} (HTTP 401)` }
    }
    return runOpenAiCompatible({
      baseUrl: backendCfg.baseUrl,
      apiKey,
      model: tierModel || 'default',
      prompt,
      systemPrompt,
      timeoutMs,
    })
  }

  if (backendCfg?.kind === 'anthropic-api') {
    const apiKey = backendCfg.apiKeyEnv ? resolveSecret(backendCfg.apiKeyEnv) : ''
    if (backendCfg.apiKeyEnv && !apiKey) {
      return { ok: false, code: 401, output: '', error: `Missing ${backendCfg.apiKeyEnv} (HTTP 401)` }
    }
    return runAnthropicApi({
      baseUrl: backendCfg.baseUrl,
      apiKey,
      model: tierModel || 'claude-3-5-haiku-latest',
      prompt,
      systemPrompt,
      timeoutMs,
    })
  }

  if (backendCfg?.kind === 'local') {
    const probed = await probeLocalServer(backendCfg)
    if (!probed.available) {
      return {
        ok: false,
        code: 1,
        output: '',
        error: `Local plugin "${backendId}" server unavailable (${backendCfg.baseUrl || 'auto-probe'})`,
      }
    }
    return runOpenAiCompatible({
      baseUrl: probed.baseUrl,
      apiKey: 'local',
      model: tierModel || probed.model,
      prompt,
      systemPrompt,
      timeoutMs,
    })
  }

  if (backendCfg?.kind === 'cli' && backendCfg.command) {
    const args = Array.isArray(backendCfg.args) ? backendCfg.args : []
    const extraWriteDirs = collectProfileWriteDirs(backendCfg?.env)
    const wrapped = wrapCommandWithSandbox(backendCfg.command, args, {
      cwd,
      writeMode,
      allowNetwork: backendCfg.vendor !== 'local',
      sandboxMode,
      extraWriteDirs,
    })
    const res = await spawnWithStdin(wrapped.cmd, wrapped.args, {
      cwd,
      stdinText: fullPrompt,
      timeoutMs,
      env: cliEnv,
    })
    return {
      ok: res.ok,
      code: res.code,
      signal: res.signal,
      output: res.stdout.trim(),
      error: res.ok ? '' : (res.stderr.trim() || res.stdout.trim() || `${backendId} exited with code ${res.code}`),
      model: tierModel || backendId,
      usage: null,
    }
  }

  return { ok: false, code: 1, output: '', error: `Unknown engine: ${backendId}` }
}

export async function checkCommandExists(cmd) {
  const whichCmd = process.platform === 'win32' ? 'where' : 'which'
  const res = await spawnWithStdin(whichCmd, [cmd], { timeoutMs: 3000 })
  return { available: res.ok && Boolean(res.stdout.trim()), path: res.stdout.trim().split(/\r?\n/)[0] || '' }
}
