// Git-backed shadow checkpoints, worktree isolation, and stateless backpressure loop (zero dependencies).
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shellTouchesDataDir } from './config-guard.mjs'
import { evaluateCommandPolicy, loadRepoPolicy } from './policy.mjs'
import { wrapCommandWithSandbox } from './sandbox.mjs'
import { compactDiff, compactOutput } from './aci.mjs'
import { spawnWithStdin } from './backends.mjs'
import { atomicWriteFileSync, getDataDir, normForCompare } from './config.mjs'

const IS_WIN = process.platform === 'win32'
const MAX_CHECKPOINTS = 25
const GIT_TIMEOUT_MS = 15000
const VERIFY_TIMEOUT_MS = 60000

async function git(cwd, args, timeoutMs = GIT_TIMEOUT_MS) {
  return spawnWithStdin('git', args, { cwd, timeoutMs })
}

async function isGitRepo(cwd) {
  if (!cwd || !existsSync(cwd)) return false
  const res = await git(cwd, ['rev-parse', '--is-inside-work-tree'])
  return res.ok && res.stdout.trim() === 'true'
}

function checkpointsPath(dataDir) {
  return join(dataDir, 'checkpoints.json')
}

function loadCheckpoints(dataDir) {
  const filePath = checkpointsPath(dataDir)
  try {
    if (existsSync(filePath)) {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
      if (Array.isArray(parsed)) return parsed
    }
  } catch {
    // Recover cleanly from corrupt checkpoints file
  }
  return []
}

function saveCheckpoints(entries, dataDir) {
  const trimmed = entries.length > MAX_CHECKPOINTS
    ? entries.slice(entries.length - MAX_CHECKPOINTS)
    : entries
  atomicWriteFileSync(checkpointsPath(dataDir), JSON.stringify(trimmed, null, 2) + '\n')
}

function makeCheckpointId() {
  return `cp-${Date.now()}-${randomBytes(3).toString('hex')}`
}

/**
 * Creates a non-destructive git shadow checkpoint using `git stash create`
 * (or records HEAD when working tree is clean) without mutating the working tree or stash list.
 */
export async function createShadowCheckpoint(cwd, { dataDir = getDataDir(), task = '' } = {}) {
  if (!(await isGitRepo(cwd))) {
    return { created: false, reason: 'not-git-repo' }
  }

  const stashRes = await git(cwd, ['stash', 'create'])
  const stashSha = stashRes.ok ? stashRes.stdout.trim() : ''

  let ref = stashSha
  let kind = 'stash'

  if (!ref) {
    const headRes = await git(cwd, ['rev-parse', 'HEAD'])
    if (!headRes.ok || !headRes.stdout.trim()) {
      return { created: false, reason: 'no-head' }
    }
    ref = headRes.stdout.trim()
    kind = 'head'
  }

  const id = makeCheckpointId()
  const entry = {
    id,
    cwd: normForCompare(cwd),
    ref,
    kind,
    task: String(task || '').slice(0, 300),
    ts: new Date().toISOString(),
  }

  const entries = loadCheckpoints(dataDir)
  entries.push(entry)
  saveCheckpoints(entries, dataDir)

  return { created: true, id, ref, kind }
}

/**
 * Lists shadow checkpoints for `cwd`, newest first.
 */
export function listCheckpoints(cwd, dataDir = getDataDir()) {
  const entries = loadCheckpoints(dataDir)
  const target = cwd ? normForCompare(cwd) : ''
  const filtered = target
    ? entries.filter((e) => e && normForCompare(e.cwd) === target)
    : entries.filter(Boolean)
  return filtered.slice().reverse()
}

/**
 * Rewinds tracked working tree state in `cwd` to a specific checkpoint (or the latest for `cwd`).
 */
export async function rewindCheckpoint(cwd, { checkpointId = '', dataDir = getDataDir() } = {}) {
  const candidates = listCheckpoints(cwd, dataDir)
  const cp = checkpointId
    ? candidates.find((e) => e.id === checkpointId)
    : candidates[0]

  if (!cp) {
    return { ok: false, id: checkpointId || '', ref: '', kind: '', error: 'Checkpoint not found' }
  }

  if (!(await isGitRepo(cwd))) {
    return { ok: false, id: cp.id, ref: cp.ref, kind: cp.kind, error: 'Not a git repository' }
  }

  // Unstage any staged tracked changes so working tree and index restore cleanly
  await git(cwd, ['reset', '-q'])
  const checkoutRes = await git(cwd, ['checkout', '--', '.'])
  if (!checkoutRes.ok) {
    return {
      ok: false,
      id: cp.id,
      ref: cp.ref,
      kind: cp.kind,
      error: (checkoutRes.stderr || checkoutRes.stdout || 'git checkout failed').trim(),
    }
  }

  if (cp.kind === 'stash') {
    let applyRes = await git(cwd, ['stash', 'apply', '--index', cp.ref])
    if (!applyRes.ok) {
      applyRes = await git(cwd, ['stash', 'apply', cp.ref])
    }
    if (!applyRes.ok) {
      return {
        ok: false,
        id: cp.id,
        ref: cp.ref,
        kind: cp.kind,
        error: (applyRes.stderr || applyRes.stdout || 'git stash apply failed').trim(),
      }
    }
  }

  return { ok: true, id: cp.id, ref: cp.ref, kind: cp.kind }
}

/**
 * Executes `fn(wtDir)` inside an isolated detached git worktree, captures `git diff HEAD`
 * (including newly created untracked files via `git add -N .`), and always removes the worktree.
 */
export async function runInWorktree(cwd, fn) {
  if (!(await isGitRepo(cwd))) {
    return { ok: false, diff: '', result: null, error: 'Not a git repository' }
  }

  const wtDir = join(tmpdir(), `anvil-wt-${process.pid}-${Date.now()}-${randomBytes(2).toString('hex')}`)
  const addRes = await git(cwd, ['worktree', 'add', '--detach', wtDir, 'HEAD'])
  if (!addRes.ok) {
    try {
      rmSync(wtDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup error
    }
    return {
      ok: false,
      diff: '',
      result: null,
      error: (addRes.stderr || addRes.stdout || 'git worktree add failed').trim(),
    }
  }

  try {
    const result = await fn(wtDir)
    // Mark untracked files with intent-to-add so `git diff HEAD` captures new files
    await git(wtDir, ['add', '-N', '.'])
    const diffRes = await git(wtDir, ['diff', 'HEAD'])
    const diff = diffRes.ok ? diffRes.stdout : ''
    return { ok: true, diff, result }
  } finally {
    try {
      await git(cwd, ['worktree', 'remove', '--force', wtDir])
    } catch {
      // ignore cleanup error
    }
    try {
      rmSync(wtDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup error
    }
  }
}

async function captureCompactGitDiff(cwd) {
  if (!(await isGitRepo(cwd))) return ''
  let diffRes = await git(cwd, ['diff', 'HEAD'])
  if (!diffRes.ok) {
    diffRes = await git(cwd, ['diff'])
  }
  return diffRes.ok ? compactDiff(diffRes.stdout, 16000) : ''
}

/**
 * Stateless backpressure loop: runs `runTurn` followed by `verifyCmd` up to `maxIter` (clamped [1, 5]).
 * Each retry receives only the compacted current git diff and compacted verification output.
 */
export async function runBackpressureLoop({
  cwd, verifyCmd, maxIter = 3, runTurn,
  dataDir = getDataDir(), repoPolicy = loadRepoPolicy(cwd), sandboxMode = 'auto',
}) {
  const rawIter = Number(maxIter)
  const limit = Number.isFinite(rawIter) ? Math.min(5, Math.max(1, Math.trunc(rawIter))) : 3

  if (!verifyCmd || typeof verifyCmd !== 'string') {
    return { ok: false, iterations: 0, lastTurn: null, verifyOutput: '', error: 'Missing verifyCmd' }
  }

  const denied = evaluateCommandPolicy(repoPolicy, verifyCmd)
  if (denied.denied || shellTouchesDataDir(verifyCmd, dataDir)) {
    return { ok: false, iterations: 0, lastTurn: null, verifyOutput: '', error: denied.reason || 'Blocked by config_guard' }
  }
  let wrapped
  try {
    wrapped = wrapCommandWithSandbox(IS_WIN ? 'cmd' : 'sh', [IS_WIN ? '/c' : '-c', verifyCmd], {
      cwd, writeMode: true, sandboxMode,
    })
  } catch (err) {
    return { ok: false, iterations: 0, lastTurn: null, verifyOutput: '', error: err.message }
  }

  let feedback = ''
  let lastTurn = null
  let verifyOutput = ''

  for (let iter = 1; iter <= limit; iter++) {
    const turnResult = await runTurn({ iteration: iter, feedback })
    lastTurn = turnResult
    if (!turnResult || !turnResult.ok) {
      return { ok: false, iterations: iter, lastTurn: turnResult, verifyOutput: '' }
    }

    const verify = await spawnWithStdin(wrapped.cmd, wrapped.args, { cwd, timeoutMs: VERIFY_TIMEOUT_MS })
    const combined = [verify.stdout, verify.stderr].filter(Boolean).join('\n')
    verifyOutput = compactOutput(combined, 4000)

    if (verify.ok) {
      return { ok: true, iterations: iter, lastTurn: turnResult, verifyOutput }
    }

    if (iter < limit) {
      const diffPacket = await captureCompactGitDiff(cwd)
      const sections = []
      if (diffPacket) sections.push(`Current git diff:\n${diffPacket}`)
      sections.push(`Verification failed (exit ${verify.code}):\n${verifyOutput || '(no output)'}`)
      feedback = sections.join('\n\n')
    }
  }

  return {
    ok: false,
    iterations: limit,
    lastTurn,
    verifyOutput,
    error: 'Backpressure verifyCmd did not pass within maxIter',
  }
}
