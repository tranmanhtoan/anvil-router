import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createShadowCheckpoint,
  listCheckpoints,
  rewindCheckpoint,
  runBackpressureLoop,
  runInWorktree,
} from '../src/git-safety.mjs'

function gitSync(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function createTempRepo() {
  const repoDir = mkdtempSync(join(tmpdir(), 'anvil-git-safety-repo-'))
  gitSync(repoDir, ['init'])
  gitSync(repoDir, ['config', 'user.email', 'test@anvil.local'])
  gitSync(repoDir, ['config', 'user.name', 'Anvil Test'])
  writeFileSync(join(repoDir, 'app.mjs'), 'export const value = 1\n', 'utf8')
  gitSync(repoDir, ['add', 'app.mjs'])
  gitSync(repoDir, ['commit', '-m', 'initial commit'])
  return repoDir
}

test('createShadowCheckpoint returns not-git-repo for non-git directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-nongit-'))
  const dataDir = mkdtempSync(join(tmpdir(), 'anvil-data-'))
  try {
    const res = await createShadowCheckpoint(dir, { dataDir, task: 'test' })
    assert.deepEqual(res, { created: false, reason: 'not-git-repo' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('createShadowCheckpoint + rewindCheckpoint restores dirty and clean tracked state without polluting stash list', async () => {
  const repoDir = createTempRepo()
  const dataDir = mkdtempSync(join(tmpdir(), 'anvil-cp-data-'))
  const filePath = join(repoDir, 'app.mjs')

  try {
    // 1. Clean tree checkpoint -> kind: 'head'
    const cpHead = await createShadowCheckpoint(repoDir, { dataDir, task: 'before edit 1' })
    assert.equal(cpHead.created, true)
    assert.equal(cpHead.kind, 'head')
    assert.ok(cpHead.id && cpHead.ref)

    // Modify file to an intermediate dirty state
    writeFileSync(filePath, 'export const value = 2 // dirty checkpoint\n', 'utf8')

    // 2. Dirty tree checkpoint -> kind: 'stash'
    const cpStash = await createShadowCheckpoint(repoDir, { dataDir, task: 'before edit 2' })
    assert.equal(cpStash.created, true)
    assert.equal(cpStash.kind, 'stash')
    assert.equal(gitSync(repoDir, ['stash', 'list']), '', 'git stash list must stay empty')

    // List checkpoints: newest first
    const listed = listCheckpoints(repoDir, dataDir)
    assert.equal(listed.length, 2)
    assert.equal(listed[0].id, cpStash.id)
    assert.equal(listed[1].id, cpHead.id)

    // Overwrite file with broken edit
    writeFileSync(filePath, 'export const value = BROKEN\n', 'utf8')

    // Rewind to latest (dirty stash checkpoint)
    const rw1 = await rewindCheckpoint(repoDir, { dataDir })
    assert.equal(rw1.ok, true)
    assert.equal(rw1.id, cpStash.id)
    assert.equal(readFileSync(filePath, 'utf8'), 'export const value = 2 // dirty checkpoint\n')

    // Rewind to earlier clean HEAD checkpoint by explicit id
    const rw2 = await rewindCheckpoint(repoDir, { checkpointId: cpHead.id, dataDir })
    assert.equal(rw2.ok, true)
    assert.equal(rw2.id, cpHead.id)
    assert.equal(readFileSync(filePath, 'utf8'), 'export const value = 1\n')
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('runInWorktree isolates edits and new files, returns full diff, and cleans up worktree', async () => {
  const repoDir = createTempRepo()
  const mainAppPath = join(repoDir, 'app.mjs')
  const mainNewPath = join(repoDir, 'added.mjs')
  let capturedWtDir = ''

  try {
    const res = await runInWorktree(repoDir, async (wtDir) => {
      capturedWtDir = wtDir
      assert.ok(existsSync(wtDir), 'worktree dir should exist inside callback')
      writeFileSync(join(wtDir, 'app.mjs'), 'export const value = 42\n', 'utf8')
      writeFileSync(join(wtDir, 'added.mjs'), 'export const added = true\n', 'utf8')
      return { status: 'edited' }
    })

    assert.equal(res.ok, true)
    assert.deepEqual(res.result, { status: 'edited' })
    assert.ok(res.diff.includes('app.mjs'), 'diff should include modified tracked file')
    assert.ok(res.diff.includes('+export const value = 42'), 'diff should include modified content')
    assert.ok(res.diff.includes('added.mjs'), 'diff should include newly created file')
    assert.ok(res.diff.includes('+export const added = true'), 'diff should include new file content')

    // Main repo must remain untouched
    assert.equal(readFileSync(mainAppPath, 'utf8'), 'export const value = 1\n')
    assert.equal(existsSync(mainNewPath), false)

    // Temp worktree must be removed
    assert.ok(capturedWtDir)
    assert.equal(existsSync(capturedWtDir), false, 'temp worktree directory must be removed')
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('runBackpressureLoop retries with stateless feedback and passes on iteration 2', async () => {
  const repoDir = createTempRepo()
  const filePath = join(repoDir, 'app.mjs')
  const seenFeedback = []

  try {
    const verifyCmd = `node -e "import('./app.mjs').then(m => { if (m.value !== 99) { console.error('expected 99, got ' + m.value); process.exit(1) } console.log('PASS 99') })"`

    const res = await runBackpressureLoop({
      cwd: repoDir,
      verifyCmd,
      maxIter: 3,
      runTurn: async ({ iteration, feedback }) => {
        seenFeedback.push({ iteration, feedback })
        if (iteration === 1) {
          writeFileSync(filePath, 'export const value = 50\n', 'utf8')
        } else if (iteration === 2) {
          writeFileSync(filePath, 'export const value = 99\n', 'utf8')
        }
        return { ok: true, output: `turn-${iteration}` }
      },
    })

    assert.equal(res.ok, true)
    assert.equal(res.iterations, 2)
    assert.deepEqual(res.lastTurn, { ok: true, output: 'turn-2' })
    assert.ok(res.verifyOutput.includes('PASS 99'))

    assert.equal(seenFeedback.length, 2)
    assert.equal(seenFeedback[0].feedback, '', 'iteration 1 must receive empty feedback')
    assert.ok(seenFeedback[1].feedback.includes('expected 99, got 50'), 'iteration 2 must receive verify failure')
    assert.ok(seenFeedback[1].feedback.includes('+export const value = 50'), 'iteration 2 must receive compacted git diff')
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('runBackpressureLoop clamps maxIter to [1, 5] and reports failure when verifyCmd never passes', async () => {
  const repoDir = createTempRepo()
  let calls = 0

  try {
    const res = await runBackpressureLoop({
      cwd: repoDir,
      verifyCmd: 'node -e "console.error(\'still failing\'); process.exit(1)"',
      maxIter: 99,
      runTurn: async ({ iteration }) => {
        calls++
        return { ok: true, output: `attempt-${iteration}` }
      },
    })

    assert.equal(res.ok, false)
    assert.equal(calls, 5, 'maxIter > 5 must be clamped to 5')
    assert.equal(res.iterations, 5)
    assert.equal(res.error, 'Backpressure verifyCmd did not pass within maxIter')
    assert.ok(res.verifyOutput.includes('still failing'))

    // Also test maxIter < 1 clamps to 1
    let lowCalls = 0
    const resLow = await runBackpressureLoop({
      cwd: repoDir,
      verifyCmd: 'node -e "process.exit(1)"',
      maxIter: 0,
      runTurn: async () => {
        lowCalls++
        return { ok: true }
      },
    })
    assert.equal(resLow.ok, false)
    assert.equal(lowCalls, 1, 'maxIter < 1 must be clamped to 1')
    assert.equal(resLow.iterations, 1)
  } finally {
    rmSync(repoDir, { recursive: true, force: true })
  }
})

test('verification enforces repo policy and config_guard before a turn', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'anvil-verify-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(join(cwd, '.anvil-policy.json'), JSON.stringify({ denyCommands: ['forbidden'] }))
  for (const [verifyCmd, reason] of [['forbidden', /denyCommands/], ['echo change > ~/.anvil-router/config.json', /config_guard/]]) {
    const result = await runBackpressureLoop({ cwd, verifyCmd, runTurn: () => assert.fail('unexpected turn') })
    assert.equal(result.iterations, 0)
    assert.match(result.error, reason)
  }
})

test('required Seatbelt confines verification writes to the workspace', {
  skip: process.platform !== 'darwin' || !tmpdir().startsWith('/var/folders/'),
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'anvil-seatbelt-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = mkdtempSync(join(root, 'workspace-'))
  const result = await runBackpressureLoop({
    cwd, sandboxMode: 'required', maxIter: 1,
    verifyCmd: 'echo inside > inside && echo outside > ../outside',
    runTurn: () => ({ ok: true }),
  })
  assert.equal(result.ok, false)
  assert.equal(existsSync(join(cwd, 'inside')), true)
  assert.equal(existsSync(join(root, 'outside')), false)
})
