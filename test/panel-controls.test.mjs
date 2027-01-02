import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyControl, inventory } from '../src/panel-controls.mjs'
import { loadConfig } from '../src/config.mjs'
import { HealthStore } from '../src/health.mjs'
import { upsertCodexToml } from '../src/installers.mjs'

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'anvil-controls-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, '.anvil-router')
  return { home, dir, read: () => inventory(dir,home),
    run: (action,id,value,plugin) => applyControl({action,id,value,plugin},dir,home) }
}

test('panel controls preserve unrelated settings and reset one backend', t => {
  const {run,dir} = fixture(t)
  assert.throws(()=>run('setting','writeMode','false'))
  assert.throws(()=>run('setting','sandbox','invalid'))
  assert.throws(()=>run('backend','__proto__',true))
  run('setting','sandbox','required')
  run('setting','autoRefresh',true)
  run('setting','cache',false)
  run('backend','codex',false)
  run('promote','claude')
  const c = loadConfig(dir)
  assert.equal(c.routingOrder[0],'claude')
  assert.equal(c.manualBackends.codex,false)
  assert.equal(c.cache.enabled,false)
  assert.equal(c.features.autoRefresh,true)
  assert.equal(c.sandbox,'required')
  assert.equal(JSON.parse(readFileSync(join(dir,'config.json.anvil.bak'))).routingOrder[0],'codex')
  const h = new HealthStore(dir)
  h.recordFailure('claude','network')
  h.recordFailure('codex','network')
  run('reset','claude')
  assert.deepEqual(Object.keys(new HealthStore(dir).data),['codex'])
})

test('panel inventory, protected entries, catalog and IDE installation round-trip in a temporary home', t => {
  const {run,read,home} = fixture(t)
  const folder = join(home,'.agents','skills','sample')
  mkdirSync(folder,{recursive:true})
  writeFileSync(join(folder,'SKILL.md'),'demo')
  const item = read().installedExtensions[0]
  run('extension',item.uid,false)
  assert.equal(read().installedExtensions[0].enabled,false)
  run('extension',item.uid,true)
  assert.equal(readFileSync(join(folder,'SKILL.md'),'utf8'),'demo')
  run('add','example',true,{id:'example',name:'Example',kind:'skill'})
  assert.ok(read().plugins.find(x=>x.id==='example').enabled)
  run('catalog','example',false)
  assert.equal(read().plugins.find(x=>x.id==='example').enabled,false)
  run('ide','codex',true)
  const mcp = read().installedExtensions.find(x=>x.ide==='codex')
  assert.ok(mcp.protected)
  assert.throws(()=>run('extension',mcp.uid,false))
  assert.ok(!('path' in mcp))
  run('ide','codex',false)
  assert.equal(read().ideStatus.find(x=>x.target==='codex').installed,false)
  const existing = '[mcp_servers.anvil_router]\ncommand = "old"\nargs = ["old"]\n[other]\nx = 1'
  const next = upsertCodexToml(existing,'new')
  assert.ok(!next.includes('old'))
  assert.ok(next.includes('[other]\nx = 1'))
})
