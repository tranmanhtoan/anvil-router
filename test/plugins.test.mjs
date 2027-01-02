import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { handleRpcRequest } from '../bin/mcp-server.mjs'
import { syncPluginToRuntime, uninstallPluginFromRuntime } from '../src/plugin-runtime.mjs'
import { loadConfig, writeConfig } from '../src/config.mjs'
import { discoverInstalledExtensions, toggleInstalledExtension } from '../src/ide-discovery.mjs'
import { getInstallStatus, installTargets, uninstallTarget } from '../src/installers.mjs'
import {
  normalizePluginInput,
  addPlugin,
  getEnabledInstructionPlugins,
  getPlugin,
  listPlugins,
  removePlugin,
  setPluginEnabled,
  togglePlugin,
  updatePlugin,
} from '../src/plugins.mjs'
import { runWithFailover } from '../src/router.mjs'

function makeTmpDir(prefix = 'anvil-plugins-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('default starter plugins are present, disabled by default, and stay deleted after removePlugin', () => {
  const dataDir = makeTmpDir()
  const fakeHome = makeTmpDir('anvil-home-')
  try {
    const initial = listPlugins(dataDir, { home: fakeHome })
    assert.ok(initial.length >= 7)
    const ids = initial.map((p) => p.id)
    assert.ok(ids.includes('context7'))
    assert.ok(ids.includes('codegraph'))
    assert.ok(ids.includes('superpowers'))
    assert.ok(ids.includes('frontend-design'))
    assert.ok(ids.includes('ponytail'))
    assert.ok(ids.includes('sequential-thinking'))
    assert.ok(ids.includes('playwright'))
    assert.equal(initial.every((p) => p.enabled === false), true)

    removePlugin('frontend-design', dataDir, { home: fakeHome })
    assert.equal(getPlugin('frontend-design', dataDir, { home: fakeHome }), null)
    assert.equal(listPlugins(dataDir, { home: fakeHome }).some((p) => p.id === 'frontend-design'), false)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('plugin CRUD: add, edit, enable, disable, toggle, and remove sync to real Antigravity runtime paths', () => {
  const dataDir = makeTmpDir()
  const fakeHome = makeTmpDir('anvil-home-')
  const opts = { home: fakeHome, allowNetworkClone: false }
  try {
    // 1. MCP plugin writes/removes entry in ~/.gemini/antigravity/mcp_config.json
    setPluginEnabled('context7', true, dataDir, opts)
    const mcpPath = join(fakeHome, '.gemini', 'antigravity', 'mcp_config.json')
    assert.equal(existsSync(mcpPath), true)
    assert.equal(JSON.parse(readFileSync(mcpPath, 'utf8')).mcpServers.context7.command, 'npx')

    setPluginEnabled('context7', false, dataDir, opts)
    assert.equal(JSON.parse(readFileSync(mcpPath, 'utf8')).mcpServers.context7, undefined)

    // 2. Skill plugin creates SKILL.md, moves to .disabled on disable, and deletes on remove
    const created = addPlugin(
      {
        id: 'my-skill',
        name: 'My Custom Skill',
        kind: 'skill',
        description: 'Helpful coding skill',
        repoUrl: 'https://github.com/example/my-skill',
        instructions: 'Always write unit tests.',
        enabled: false,
      },
      dataDir,
      opts,
    )
    assert.equal(created.id, 'my-skill')
    assert.equal(created.enabled, false)

    const skillFile = join(fakeHome, '.gemini', 'antigravity', 'skills', 'my-skill', 'SKILL.md')
    const disabledSkillDir = join(fakeHome, '.gemini', 'antigravity', 'skills', '.disabled', 'my-skill')

    const enabled = setPluginEnabled('my-skill', true, dataDir, opts)
    assert.equal(enabled.enabled, true)
    assert.equal(existsSync(skillFile), true)
    assert.ok(readFileSync(skillFile, 'utf8').includes('Always write unit tests.'))
    assert.equal(getEnabledInstructionPlugins(loadConfig(dataDir)).some((p) => p.id === 'my-skill'), true)

    const edited = updatePlugin('my-skill', { name: 'Updated Skill', description: 'New desc' }, dataDir, opts)
    assert.equal(edited.name, 'Updated Skill')
    assert.equal(edited.description, 'New desc')
    assert.equal(edited.enabled, true)

    const toggled = togglePlugin('my-skill', dataDir, opts)
    assert.equal(toggled.enabled, false)
    assert.equal(existsSync(skillFile), false)
    assert.equal(existsSync(disabledSkillDir), true)

    const removed = removePlugin('my-skill', dataDir, opts)
    assert.equal(removed.id, 'my-skill')
    assert.equal(getPlugin('my-skill', dataDir, opts), null)
    assert.equal(existsSync(disabledSkillDir), false)

    // 3. Plugin kind creates plugin.json + rules/AGENTS.md and uninstallOnly keeps catalog card
    setPluginEnabled('superpowers', true, dataDir, opts)
    const pluginManifest = join(fakeHome, '.gemini', 'config', 'plugins', 'superpowers', 'plugin.json')
    assert.equal(existsSync(pluginManifest), true)

    removePlugin('superpowers', dataDir, { ...opts, uninstallOnly: true })
    assert.equal(existsSync(pluginManifest), false)
    assert.equal(getPlugin('superpowers', dataDir, opts)?.enabled, false)

    // 4. Ponytail multi-directory skill toggle in ~/.gemini/config/skills/
    const cfgSkillsBase = join(fakeHome, '.gemini', 'config', 'skills')
    mkdirSync(join(cfgSkillsBase, 'ponytail'), { recursive: true })
    mkdirSync(join(cfgSkillsBase, 'ponytail-review'), { recursive: true })
    writeFileSync(join(cfgSkillsBase, 'ponytail', 'SKILL.md'), '# Ponytail\n', 'utf8')
    writeFileSync(join(cfgSkillsBase, 'ponytail-review', 'SKILL.md'), '# Review\n', 'utf8')

    assert.equal(getPlugin('ponytail', dataDir, opts)?.installed, true)
    setPluginEnabled('ponytail', false, dataDir, opts)
    assert.equal(existsSync(join(cfgSkillsBase, 'ponytail')), false)
    assert.equal(existsSync(join(cfgSkillsBase, '.disabled', 'ponytail', 'SKILL.md')), true)
    assert.equal(existsSync(join(cfgSkillsBase, '.disabled', 'ponytail-review', 'SKILL.md')), true)

    setPluginEnabled('ponytail', true, dataDir, opts)
    assert.equal(existsSync(join(cfgSkillsBase, 'ponytail', 'SKILL.md')), true)
    assert.equal(existsSync(join(cfgSkillsBase, 'ponytail-review', 'SKILL.md')), true)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('plugin validation rejects reserved IDs, invalid kinds, invalid URLs, and incomplete backend configs', () => {
  const dataDir = makeTmpDir()
  try {
    assert.throws(() => addPlugin({ id: 'codex', name: 'Bad', kind: 'mcp' }, dataDir), /reserved/i)
    assert.throws(() => addPlugin({ id: 'bad id!', name: 'Bad', kind: 'mcp' }, dataDir), /Plugin ID/i)
    assert.throws(() => addPlugin({ id: 'bad-kind', name: 'Bad', kind: 'invalid' }, dataDir), /Invalid plugin kind/i)
    assert.throws(() => addPlugin({ id: 'bad-url', name: 'Bad', kind: 'mcp', repoUrl: 'ftp://example.com' }, dataDir), /Invalid URL/i)
    assert.throws(() => addPlugin({ id: 'bad-api', name: 'Bad', kind: 'backend', transport: 'openai-compatible' }, dataDir), /requires a baseUrl/i)
    assert.throws(() => addPlugin({ id: 'bad-cli', name: 'Bad', kind: 'backend', transport: 'cli' }, dataDir), /requires a command/i)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('backend plugin integrates with routingOrder and runWithFailover (respecting enable/disable/remove)', async () => {
  const dataDir = makeTmpDir()
  const wsDir = makeTmpDir('anvil-ws-')
  try {
    const opts = { home: wsDir }
    symlinkSync(dataDir, join(wsDir, '.gemini'), 'dir')
    const added = addPlugin(
      {
        id: 'deepseek',
        name: 'DeepSeek',
        kind: 'backend',
        transport: 'openai-compatible',
        vendor: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKeyEnv: 'DEEPSEEK_API_KEY',
        model: 'deepseek-chat',
        enabled: true,
      },
      dataDir, opts,
    )
    assert.equal(added.runtime.synced, true)
    assert.equal(added.runtimePath, 'config.json')
    assert.deepEqual(uninstallPluginFromRuntime(added, opts), { removed: true })

    const cfg = loadConfig(dataDir)
    const dsIdx = cfg.routingOrder.indexOf('deepseek')
    const localIdx = cfg.routingOrder.indexOf('local')
    assert.ok(dsIdx >= 0 && dsIdx < localIdx, 'cloud backend plugin should be ordered before local')

    const res = await runWithFailover({
      tier: 'medium',
      prompt: 'Hello plugin',
      cwd: wsDir,
      allowedWorkspaces: [wsDir],
      preferredBackend: 'deepseek',
      dataDir,
      executor: async (backendId, backendCfg) => ({
        ok: true,
        code: 0,
        output: `handled by ${backendId}:${backendCfg.model}`,
        error: '',
        model: backendCfg.model,
      }),
    })
    assert.equal(res.ok, true)
    assert.equal(res.backend, 'deepseek')
    assert.equal(res.vendor, 'deepseek')
    assert.equal(res.output, 'handled by deepseek:deepseek-chat')

    setPluginEnabled('deepseek', false, dataDir, opts)
    const resAfterDisable = await runWithFailover({
      tier: 'medium',
      prompt: 'Hello after disable',
      cwd: wsDir,
      allowedWorkspaces: [wsDir],
      preferredBackend: 'deepseek',
      dataDir,
      executor: async (backendId) => ({
        ok: true,
        code: 0,
        output: `handled by ${backendId}`,
        error: '',
        model: 'm',
      }),
    })
    assert.equal(resAfterDisable.ok, true)
    assert.notEqual(resAfterDisable.backend, 'deepseek')

    removePlugin('deepseek', dataDir, opts)
    assert.equal(loadConfig(dataDir).routingOrder.includes('deepseek'), false)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('client capabilities never authorize plugin mutations', async () => {
  await handleRpcRequest({ id: 1, method: 'initialize', params: { clientInfo: { name: 'antigravity' }, capabilities: { ui: {} } } })
  const list = await handleRpcRequest({ id: 2, method: 'tools/list' })
  assert.ok(!list.result.tools.some(t => ['anvil_router_app_action','anvil_confirm_change'].includes(t.name)))
  for (const action of ['add_plugin', 'update_plugin', 'toggle_plugin', 'disable_plugin', 'enable_plugin', 'remove_plugin']) {
    const result = await handleRpcRequest({
      id: 3, method: 'tools/call', params: { name: 'anvil_router_app_action', arguments: { action } },
    })
    assert.equal(result.error.code, -32602)
  }
})

test('plugin normalization and runtime reject unsafe paths and clone URLs', t => {
  const home = makeTmpDir()
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const base = join(home, '.gemini', 'antigravity', 'skills')
  mkdirSync(join(base, 'safe'), { recursive: true })
  for (const id of ['..', '../escape', 'a/b', 'a\\b', '.hidden', '', 1]) {
    const plugin = { kind: 'skill', id: 'demo', skillDirs: ['safe', id] }
    assert.throws(() => normalizePluginInput(plugin), /directory/)
    assert.equal(uninstallPluginFromRuntime(plugin, { home }).removed, false)
    assert.ok(existsSync(join(base, 'safe')))
  }
  for (const gitCloneUrl of ['--option', 'http://example.invalid', 'file:///tmp', 'https://']) {
    const plugin = { kind: 'plugin', id: 'demo', enabled: true, gitCloneUrl }
    assert.throws(() => normalizePluginInput(plugin), /HTTPS/)
    assert.match(syncPluginToRuntime(plugin, { home }).error, /HTTPS/)
  }
  symlinkSync(home, join(base, '.disabled'), 'dir')
  assert.equal(syncPluginToRuntime({ kind: 'skill', id: 'safe', enabled: false }, { home }).synced, false)
})

test('symlink in mcp_config.json does not reject skill plugins and listPlugins isolates per-plugin errors', () => {
  const dataDir = makeTmpDir()
  const fakeHome = makeTmpDir('anvil-home-')
  try {
    const opts = { home: fakeHome, allowNetworkClone: false }
    const added = addPlugin(
      {
        id: 'symlink-safe-skill',
        name: 'Symlink Safe Skill',
        kind: 'skill',
        enabled: true,
        instructions: 'Keep working when mcp_config.json is a symlink.',
      },
      dataDir,
      opts,
    )
    assert.equal(added.runtime.synced, true)
    assert.equal(added.runtimeActive, true)

    const antigravityDir = join(fakeHome, '.gemini', 'antigravity')
    mkdirSync(antigravityDir, { recursive: true })
    const mcpTarget = join(fakeHome, 'linked-mcp.json')
    writeFileSync(mcpTarget, JSON.stringify({ mcpServers: {} }), 'utf8')
    symlinkSync(mcpTarget, join(antigravityDir, 'mcp_config.json'))

    // Skill paths do not include mcp_config.json, so toggling still works.
    assert.equal(getPlugin('symlink-safe-skill', dataDir, { home: fakeHome })?.runtimeActive, true)
    const disabled = setPluginEnabled('symlink-safe-skill', false, dataDir, opts)
    assert.equal(disabled.runtime.synced, true)
    assert.equal(disabled.runtimeActive, false)
    setPluginEnabled('symlink-safe-skill', true, dataDir, opts)

    // One failing mcp plugin must not throw away the whole list.
    const list = listPlugins(dataDir, { home: fakeHome })
    const skill = list.find((p) => p.id === 'symlink-safe-skill')
    assert.equal(skill.runtimeActive, true)
    assert.equal(skill.runtimeError, undefined)
    const mcp = list.find((p) => p.id === 'context7')
    assert.equal(mcp.installed, false)
    assert.equal(mcp.runtimeActive, false)
    assert.match(mcp.runtimeError, /Symlink/)
    const otherSkill = list.find((p) => p.id === 'frontend-design')
    assert.equal(otherSkill.runtimeError, undefined)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('addPlugin validates runtime paths by kind before writing config', () => {
  const dataDir = makeTmpDir()
  const fakeHome = makeTmpDir('anvil-home-')
  try {
    const opts = { home: fakeHome, allowNetworkClone: false }
    const antigravityDir = join(fakeHome, '.gemini', 'antigravity')
    mkdirSync(antigravityDir, { recursive: true })
    const mcpTarget = join(fakeHome, 'linked-mcp.json')
    writeFileSync(mcpTarget, JSON.stringify({ mcpServers: {} }), 'utf8')
    symlinkSync(mcpTarget, join(antigravityDir, 'mcp_config.json'))

    // Unrelated mcp_config.json symlink must not block a skill plugin.
    const added = addPlugin(
      { id: 'mcp-link-ready', name: 'Ready', kind: 'skill', enabled: true },
      dataDir,
      opts,
    )
    assert.equal(added.runtime.synced, true)

    // A symlink in this plugin kind's own path rejects addPlugin before config write.
    rmSync(join(antigravityDir, 'skills'), { recursive: true, force: true })
    const skillsTarget = join(fakeHome, 'linked-skills')
    mkdirSync(skillsTarget, { recursive: true })
    symlinkSync(skillsTarget, join(antigravityDir, 'skills'))
    const configPath = join(dataDir, 'config.json')
    const before = readFileSync(configPath, 'utf8')
    assert.throws(
      () => addPlugin({ id: 'blocked-skill', name: 'Blocked', kind: 'skill', enabled: true }, dataDir, opts),
      /Symlink in plugin runtime path/,
    )
    assert.equal(readFileSync(configPath, 'utf8'), before)
    assert.equal(getPlugin('blocked-skill', dataDir, { home: fakeHome }), null)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('listPlugins isolates invalid plugin runtime entries without hiding other plugins', () => {
  const dataDir = makeTmpDir()
  const fakeHome = makeTmpDir('anvil-home-')
  try {
    writeConfig(
      {
        plugins: {
          'broken-skill': {
            id: 'broken-skill',
            name: 'Broken Skill',
            kind: 'skill',
            enabled: true,
            skillDirs: ['../escape'],
          },
        },
      },
      dataDir,
    )
    const list = listPlugins(dataDir, { home: fakeHome })
    const broken = list.find((p) => p.id === 'broken-skill')
    assert.ok(broken)
    assert.equal(broken.installed, false)
    assert.equal(broken.runtimeActive, false)
    assert.equal(broken.runtimePath, '')
    assert.match(broken.runtimeError, /directory/i)
    const context7 = list.find((p) => p.id === 'context7')
    assert.ok(context7)
    assert.equal(context7.runtimeError, undefined)
    assert.ok(getPlugin('context7', dataDir, { home: fakeHome }))
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('uninstallTarget removes installed IDE entries cleanly', () => {
  const fakeHome = makeTmpDir('anvil-home-')
  try {
    installTargets(['all'], { projectRoot: process.cwd(), home: fakeHome, dryRun: false })
    assert.equal(getInstallStatus({ home: fakeHome }).every((s) => s.installed), true)
    for (const target of ['antigravity', 'cursor', 'claude-code', 'codex', 'kiro']) {
      uninstallTarget(target, { home: fakeHome })
    }
    assert.equal(getInstallStatus({ home: fakeHome }).every((s) => !s.installed), true)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('discoverInstalledExtensions and toggleInstalledExtension handle plugins, skills, JSON MCPs, and Codex TOML MCPs across IDEs', () => {
  const fakeHome = makeTmpDir('anvil-ide-disc-')
  try {
    // Antigravity plugin (normal + protected anvil-router)
    mkdirSync(join(fakeHome, '.gemini', 'config', 'plugins', 'cloudflare'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.gemini', 'config', 'plugins', 'cloudflare', 'plugin.json'),
      JSON.stringify({ name: 'cloudflare', displayName: 'Cloudflare', version: '1.2.0', description: 'CF tools' }),
      'utf8',
    )
    mkdirSync(join(fakeHome, '.gemini', 'config', 'plugins', 'anvil-router'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.gemini', 'config', 'plugins', 'anvil-router', 'plugin.json'),
      JSON.stringify({ name: 'anvil-router', displayName: 'Anvil Router' }),
      'utf8',
    )

    // Antigravity skill
    mkdirSync(join(fakeHome, '.agents', 'skills', 'demo-skill'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.agents', 'skills', 'demo-skill', 'SKILL.md'),
      '---\nname: Demo Skill\ndescription: "Does demo things"\n---\n# Body\n',
      'utf8',
    )

    // Cursor MCP JSON
    mkdirSync(join(fakeHome, '.cursor'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] } } }),
      'utf8',
    )

    // Codex TOML MCP
    mkdirSync(join(fakeHome, '.codex'), { recursive: true })
    writeFileSync(
      join(fakeHome, '.codex', 'config.toml'),
      '[mcp_servers.demo_mcp]\ncommand = "node"\nargs = ["server.mjs"]\n',
      'utf8',
    )

    const items = discoverInstalledExtensions({ home: fakeHome })
    assert.equal(items.length, 5)

    // Protected anvil-router cannot be disabled
    const routerItem = items.find((x) => x.id === 'anvil-router')
    assert.equal(routerItem.protected, true)
    assert.throws(() => toggleInstalledExtension(routerItem.uid, { home: fakeHome }), /protected/i)

    // Toggle plugin OFF -> moves to .disabled, then ON -> restores
    const cf = items.find((x) => x.id === 'cloudflare')
    assert.equal(cf.name, 'Cloudflare')
    assert.equal(cf.enabled, true)
    toggleInstalledExtension(cf.uid, { home: fakeHome })
    assert.equal(existsSync(join(fakeHome, '.gemini', 'config', 'plugins', 'cloudflare')), false)
    assert.equal(existsSync(join(fakeHome, '.gemini', 'config', 'plugins', '.disabled', 'cloudflare')), true)
    toggleInstalledExtension(cf.uid, { home: fakeHome })
    assert.equal(existsSync(join(fakeHome, '.gemini', 'config', 'plugins', 'cloudflare')), true)

    // Toggle skill OFF -> moves to .disabled
    const sk = items.find((x) => x.id === 'demo-skill')
    assert.equal(sk.name, 'Demo Skill')
    assert.equal(sk.description, 'Does demo things')
    toggleInstalledExtension(sk.uid, { home: fakeHome })
    assert.equal(existsSync(join(fakeHome, '.agents', 'skills', '.disabled', 'demo-skill')), true)

    // Toggle Cursor JSON MCP OFF -> moves to _disabledMcpServers, then ON -> restores
    const curMcp = items.find((x) => x.ide === 'cursor' && x.id === 'context7')
    toggleInstalledExtension(curMcp.uid, { home: fakeHome })
    const cursorOff = JSON.parse(readFileSync(join(fakeHome, '.cursor', 'mcp.json'), 'utf8'))
    assert.equal(cursorOff.mcpServers.context7, undefined)
    assert.equal(cursorOff._disabledMcpServers.context7.command, 'npx')
    toggleInstalledExtension(curMcp.uid, { home: fakeHome })
    const cursorOn = JSON.parse(readFileSync(join(fakeHome, '.cursor', 'mcp.json'), 'utf8'))
    assert.equal(cursorOn.mcpServers.context7.command, 'npx')
    assert.equal(cursorOn._disabledMcpServers, undefined)

    // Toggle Codex TOML MCP OFF -> adds enabled = false, then ON -> removes it
    const codexMcp = items.find((x) => x.ide === 'codex' && x.id === 'demo_mcp')
    toggleInstalledExtension(codexMcp.uid, { home: fakeHome })
    assert.ok(readFileSync(join(fakeHome, '.codex', 'config.toml'), 'utf8').includes('enabled = false'))
    assert.equal(discoverInstalledExtensions({ home: fakeHome }).find((x) => x.uid === codexMcp.uid).enabled, false)
    toggleInstalledExtension(codexMcp.uid, { home: fakeHome })
    assert.equal(discoverInstalledExtensions({ home: fakeHome }).find((x) => x.uid === codexMcp.uid).enabled, true)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})
