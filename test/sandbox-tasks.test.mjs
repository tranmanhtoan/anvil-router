import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  buildSeatbeltProfile,
  clearSecretCache,
  resolveSecret,
  wrapCommandWithSandbox,
} from '../src/sandbox.mjs'
import {
  completeTask,
  createTask,
  failTask,
  getTask,
  listTasks,
} from '../src/tasks.mjs'

test('buildSeatbeltProfile enforces read-only by default and allows cwd only when writeMode is true', () => {
  const cwd = '/tmp/anvil-test-workspace'
  const roProfile = buildSeatbeltProfile({ cwd, writeMode: false, allowNetwork: true })
  assert.ok(roProfile.includes('(version 1)'))
  assert.ok(roProfile.includes('(deny file-write*)'))
  assert.ok(roProfile.includes('(subpath "/tmp")'))
  assert.ok(roProfile.includes('(subpath "/private/tmp")'))
  assert.ok(roProfile.includes('(literal "/dev/null")'))
  assert.ok(!roProfile.includes(cwd), 'read-only profile must not allow writes to cwd')
  assert.ok(!roProfile.includes('(deny network*)'), 'network should be allowed when allowNetwork is true')

  const rwProfile = buildSeatbeltProfile({
    cwd,
    writeMode: true,
    allowNetwork: true,
    extraWriteDirs: ['/tmp/anvil-extra-auth'],
  })
  assert.ok(rwProfile.includes(`(subpath "${resolve(cwd)}")`))
  assert.ok(rwProfile.includes(`(subpath "${resolve('/tmp/anvil-extra-auth')}")`))
  assert.ok(!rwProfile.includes('(deny network*)'))
})

test('buildSeatbeltProfile denies network except localhost when allowNetwork is false', () => {
  const profile = buildSeatbeltProfile({ cwd: '/tmp/ws', writeMode: false, allowNetwork: false })
  assert.ok(profile.includes('(deny network*)'))
  assert.ok(profile.includes('localhost:*'))
})

test('wrapCommandWithSandbox handles off, darwin seatbelt, linux fallback, and required throw', () => {
  const off = wrapCommandWithSandbox('codex', ['exec', '-'], { sandboxMode: 'off' })
  assert.deepEqual(off, {
    cmd: 'codex',
    args: ['exec', '-'],
    sandboxed: false,
    engine: 'none',
  })

  if (process.platform === 'darwin') {
    const wrapped = wrapCommandWithSandbox('codex', ['exec', '-'], {
      cwd: '/tmp/ws',
      writeMode: false,
      allowNetwork: true,
      sandboxMode: 'auto',
      platform: 'darwin',
    })
    assert.equal(wrapped.cmd, '/usr/bin/sandbox-exec')
    assert.equal(wrapped.args[0], '-p')
    assert.ok(wrapped.args[1].includes('(deny file-write*)'))
    assert.equal(wrapped.args[2], 'codex')
    assert.deepEqual(wrapped.args.slice(3), ['exec', '-'])
    assert.equal(wrapped.sandboxed, true)
    assert.equal(wrapped.engine, 'seatbelt')
  }

  // On macOS, linux bwrap is unavailable -> auto falls back cleanly, required throws
  const linuxAuto = wrapCommandWithSandbox('echo', ['hi'], {
    cwd: '/tmp/ws',
    sandboxMode: 'auto',
    platform: 'linux',
  })
  if (!linuxAuto.sandboxed) {
    assert.equal(linuxAuto.engine, 'fallback')
    assert.equal(linuxAuto.cmd, 'echo')
    assert.deepEqual(linuxAuto.args, ['hi'])
    assert.throws(
      () => wrapCommandWithSandbox('echo', ['hi'], { sandboxMode: 'required', platform: 'linux' }),
      /sandbox required/i,
    )
  } else {
    assert.equal(linuxAuto.engine, 'bwrap')
  }

  // Unsupported platform always throws in required mode and falls back in auto mode
  const winAuto = wrapCommandWithSandbox('echo', ['hi'], { sandboxMode: 'auto', platform: 'win32' })
  assert.equal(winAuto.sandboxed, false)
  assert.equal(winAuto.engine, 'fallback')
  assert.throws(
    () => wrapCommandWithSandbox('echo', ['hi'], { sandboxMode: 'required', platform: 'win32' }),
    /sandbox required/i,
  )
})

test('resolveSecret prioritizes env vars and caches keychain hits and misses in RAM', () => {
  clearSecretCache()

  let calls = 0
  const fakeExec = (bin, args) => {
    calls += 1
    if (args.includes('CACHED_KEY')) return 'sk-from-keychain\n'
    throw new Error('not found')
  }

  // 1) Env var wins with 0 keychain calls
  const fromEnv = resolveSecret('OPENAI_API_KEY', {
    env: { OPENAI_API_KEY: 'sk-from-env' },
    platform: 'darwin',
    execSyncFn: fakeExec,
  })
  assert.equal(fromEnv, 'sk-from-env')
  assert.equal(calls, 0)

  // 2) Keychain lookup hit is cached in RAM
  const firstHit = resolveSecret('CACHED_KEY', {
    env: {},
    platform: 'darwin',
    execSyncFn: fakeExec,
  })
  assert.equal(firstHit, 'sk-from-keychain')
  assert.equal(calls, 1)

  const secondHit = resolveSecret('CACHED_KEY', {
    env: {},
    platform: 'darwin',
    execSyncFn: fakeExec,
  })
  assert.equal(secondHit, 'sk-from-keychain')
  assert.equal(calls, 1, 'second lookup should be served from RAM cache')

  // 3) Keychain miss is also cached in RAM
  const firstMiss = resolveSecret('MISSING_KEY', {
    env: {},
    platform: 'linux',
    execSyncFn: fakeExec,
  })
  assert.equal(firstMiss, '')
  assert.equal(calls, 2)

  const secondMiss = resolveSecret('MISSING_KEY', {
    env: {},
    platform: 'linux',
    execSyncFn: fakeExec,
  })
  assert.equal(secondMiss, '')
  assert.equal(calls, 2, 'miss should be cached in RAM')

  // 4) clearSecretCache resets cache
  clearSecretCache()
  const afterClear = resolveSecret('CACHED_KEY', {
    env: {},
    platform: 'darwin',
    execSyncFn: fakeExec,
  })
  assert.equal(afterClear, 'sk-from-keychain')
  assert.equal(calls, 3)
  clearSecretCache()
})

test('tasks registry supports create, get, complete, fail, list, and 30-entry eviction cap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'anvil-tasks-test-'))
  try {
    const t1 = createTask({ kind: 'route', task: 'Analyze module A', tier: 'medium', cwd: '/tmp/a' }, dir)
    assert.ok(t1.id.startsWith('task_'))
    assert.equal(t1.status, 'running')
    assert.equal(t1.kind, 'route')
    assert.equal(t1.tier, 'medium')

    const fetched = getTask(t1.id, dir)
    assert.equal(fetched.id, t1.id)
    assert.equal(fetched.status, 'running')
    assert.equal(getTask('task_nonexistent', dir), null)

    const done = completeTask(t1.id, { output: 'Looks good', backend: 'codex' }, dir)
    assert.equal(done.status, 'completed')
    assert.deepEqual(done.result, { output: 'Looks good', backend: 'codex' })
    assert.ok(done.completedAt)

    const t2 = createTask({ kind: 'review', task: 'Review diff', tier: 'hard', cwd: '/tmp/b' }, dir)
    const failed = failTask(t2.id, new Error('Backend timeout'), dir)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.error, 'Backend timeout')
    assert.ok(failed.completedAt)

    const listed = listTasks(dir)
    assert.equal(listed.length, 2)
    assert.equal(listed[0].id, t2.id)
    assert.equal(listed[1].id, t1.id)

    // Eviction cap: add 35 more tasks -> max 30 entries kept
    const createdIds = []
    for (let i = 0; i < 35; i++) {
      const t = createTask({ kind: 'route', task: `Task #${i}`, tier: 'easy', cwd: '/tmp' }, dir)
      createdIds.push(t.id)
    }

    const capped = listTasks(dir)
    assert.equal(capped.length, 30)
    assert.equal(capped[0].id, createdIds[34], 'newest task should be first')
    assert.equal(capped[29].id, createdIds[5], 'oldest kept task should be #5')
    assert.equal(getTask(t1.id, dir), null, 'evicted task should no longer exist')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
