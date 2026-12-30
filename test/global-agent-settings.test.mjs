import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { resolveAppConfig } from '../mcp/src/config.mjs'
import { createDashboardSettings } from '../server/src/dashboard-settings.mjs'
import { createRuntimeAgentRegistry } from '../server/src/runtime/runtime-agent-registry.mjs'
import { createExecutableResolver } from '../server/src/runtime/executable-resolver.mjs'
import { createClaudeRuntimeDefinition } from '../server/src/runtime/adapters/claude.mjs'
import { createSessionSummaries } from '../server/src/session-summary.mjs'
import { createGuidedTeamPlanner } from '../server/src/collaboration/guided-planner.mjs'
import { createCollaborationRuntime } from '../server/src/collaboration-runtime.mjs'
import { createCollaborationStore } from '../server/src/collaboration/store.mjs'
import { createRunEventHub } from '../server/src/runs/run-event-hub.mjs'
import { createRunService } from '../server/src/runs/run-service.mjs'
import { createRunStore } from '../server/src/runs/run-store.mjs'

const A = { model: 'a', effort: 'high' }
const B = { model: 'b', effort: null }
const models = ['a', 'b', 'c'].map(id => ({ id, reasoningLevels: ['high', 'medium'] }))
async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tako-agents-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('discovery distinguishes missing, failed probe, live, and unverified catalogs and refreshes both caches', async () => {
  let installed = false, working = false, catalog = models, reads = 0
  const registry = createRuntimeAgentRegistry({
    resolver: createExecutableResolver({
      env: {}, candidatePaths: () => installed ? ['/mock'] : [],
      probe: async () => working && {version:'1'},
    }),
    definitions: [createClaudeRuntimeDefinition(), {
      id:'codex', launch:{}, fallbackModels:[{id:'default'}],
      fetchModels: async () => { reads++; if (!catalog) throw new Error('offline'); return catalog },
    }],
  })
  assert.equal((await registry.list())[0].installation, 'missing')
  installed = true
  assert.equal((await registry.list())[0].installation, 'unavailable')
  working = true
  assert.equal((await registry.list({all:true})).length, 2)
  assert.deepEqual((await registry.models('codex')).models, models)
  assert.equal(reads, 1)
  catalog = null
  registry.refresh()
  assert.deepEqual((await registry.models('codex')).models, [])
  catalog = [models[1]]
  assert.deepEqual((await registry.models('codex')).models, catalog)
  installed = false
  registry.refresh()
  assert.equal((await registry.list())[0].installation, 'missing')
})

test('settings save and reload per client, reject unverified overrides and can return to native', async t => {
  const dir = await workspace(t)
  const path = join(dir, '.config', 'tako')
  await mkdir(path, {recursive:true})
  const configPath = join(path,'config.json')
  await writeFile(configPath, JSON.stringify({output_dir:dir,summary_model:'c'}))
  const args = { configPath, terminalLauncher:{options:async()=>[]}, registry:{
    get: id => ({capabilities:{modelSelection:id!=='claude'}}),
    models: async () => ({source:'live', models}),
  }}
  const settings = createDashboardSettings(args)
  const save = (id, selection) => settings.update({agent_default:{id,...selection}})
  await save('codex', A)
  await save('antigravity', B)
  const config = await resolveAppConfig({homeDirectory:dir, projectRoot:dir, env:{}})
  const reloaded = createDashboardSettings({...args, initialDefaults:config.agentDefaults})
  assert.deepEqual(reloaded.defaultFor('codex'), A)
  assert.deepEqual((await reloaded.get()).settings.agent_defaults, {codex:A,antigravity:B})
  for (const selection of [{model:'default',effort:null}, {model:'x',effort:null}, {model:'a',effort:'invalid'}]) {
    await assert.rejects(save('codex', selection), {code:'SETTINGS_INVALID'})
  }
  await assert.rejects(save('claude', B), {code:'SETTINGS_INVALID'})
  assert.deepEqual(settings.defaultFor('codex'), A)
  await save('codex', {model:null,effort:null})
  assert.equal(settings.defaultFor('codex'), undefined)
  assert.equal((await settings.get()).settings.summary_model, 'c')
})

test('Action defaults are captured on enqueue across triggers, overrides and session reuse', async t => {
  const dir = await workspace(t)
  const runStore = createRunStore({databasePath:join(dir,'runs.sqlite')})
  const eventHub = createRunEventHub()
  const calls = []
  let current = A
  const service = createRunService({
    runStore, eventHub, registry:{resolve(){},get(){}}, supervisor:{start(){}},
    logStore:{open:async()=>({close:async()=>{}})}, defaultFor:()=>current,
    executeAgent:async ({spec})=>{
      calls.push([spec.model,spec.reasoning_effort,spec.resume_session_id ?? null])
      return {status:'succeeded',exit_code:0,session_id:'fixture',final_message:'done',file_changes:[]}
    },
  })
  t.after(async()=>{await service.shutdown();eventHub.close();runStore.close()})
  const schedule = {id:'test',etag:'a'.repeat(64),title:'Fixture',prompt:'hello',agent:'codex',workspace:dir,model:null,reasoning_effort:null}
  await service.create({schedule,origin:'manual'})
  current = B
  await service.whenIdle()
  await service.create({schedule,origin:'external'})
  await service.whenIdle()
  await service.create({schedule:{...schedule,model:'c'},origin:'scheduled',occurrence_key:'one',scheduled_for:'2026-09-01T00:00:00Z'})
  await service.whenIdle()
  await service.create({schedule:{...schedule,thread_mode:'reuse'},origin:'manual'})
  current = null
  await service.whenIdle()
  await service.create({schedule:{...schedule,model:'default'},origin:'catchup',occurrence_key:'two',scheduled_for:'2026-09-02T00:00:00Z'})
  await service.whenIdle()
  assert.deepEqual(calls,[['a','high',null],['b',null,null],['c',null,null],[null,null,'fixture'],[null,null,null]])
})

test('a queued team member keeps the original default through execution', async t => {
  const database = new DatabaseSync(':memory:')
  let current = A
  const store = createCollaborationStore({database,defaultFor:()=>current})
  const room = store.createRoom({title:'Team',initial_member:{runtime_id:'codex',name:'Leader'}})
  store.startConversation(room.id,{text:'hello',request_key:'first'},{workspace:'/fixture',resources:[]})
  current = B
  const calls = []
  const runtime = createCollaborationRuntime({
    store, registry: { get: () => ({ capabilities: { collaboration: true } }) },
    resources: { wait: async () => ({releaseWhenExited: async () => true}), list: () => [] },
    logs: { open: async () => ({ close: async () => {} }) },
    executeAgent: async ({spec,emit}) => {
      emit({type:'session',payload:{session_id:'fixture-session'}})
      emit({type:'turn_started',payload:{}})
      calls.push([spec.model, spec.reasoning_effort, spec.resume_session_id])
      return {status:'succeeded', execution_stopped:true, session_id:'fixture-session', final_message:'fixture done'}
    },
  })
  t.after(async () => { await runtime.close(); database.close() })
  await runtime.start('http://localhost')
  // No leader action was submitted, so Teams automatically continues the same session.
  await t.waitFor(() => assert.ok(calls.length >= 2), {timeout:2000})
  assert.deepEqual(calls[0], ['a','high',null])
  assert.deepEqual(calls[1], [null,null,'fixture-session'])
})

test('guided team creation does not pick the first model or medium', async t => {
  const database = new DatabaseSync(':memory:')
  let current = B
  const calls = []
  const planner = createGuidedTeamPlanner({
    database, memberIds:['codex'], plannerIds:['codex'], defaultFor:()=>current, workspaceRoot:await workspace(t),
    marketplace:{sources:()=>({sources:[]})}, logs:{open:async()=>({close:async()=>{}})},
    memberRuntime:async id=>({state:id==='codex'?'ready':'unavailable',models,model_override_supported:true,planning:true}),
    executeAgent:async ({spec})=>{calls.push([spec.model,spec.reasoning_effort]);return {status:'failed',final_message:'fixture stop'}},
  })
  planner.setBaseUrl('http://localhost')
  for (const [key,selection] of [['first',{}],['native',{}],['override',{model:'c'}]]) {
    const plan=planner.start({request_key:key,requirements:'test',...selection})
    current = null
    await t.waitFor(()=>assert.equal(planner.get(plan.id).status,'failed'))
  }
  await planner.close()
  database.close()
  assert.deepEqual(calls,[['b',null],[null,null],['c',null]])
})

test('summary is opt-in, keeps explicit choices and uses Codex even for another source', async t => {
  const calls=[]
  let options={}, finished=0
  const summaries = createSessionSummaries({
    workspace:await workspace(t), settings:{get:async()=>({settings:{agent_defaults:{codex:A},...options}})},
    store:{startSummary(){},summary(){},finishSummary(){finished++}},
    adapters:[{id:'antigravity',messages:async()=>({messages:[{id:'1',role:'user',text:'fixture'}]})}],
    registry:{resolve:async id=>({id}),get:id=>({createInteractiveSession:({run})=>{
      calls.push([id,run.model,run.reasoning_effort,run.ephemeral,run.sandbox_mode])
      return {start:async()=>({status:'failed'})}
    }})},
  })
  for (const [index, item] of [{},{summary_model:'default'},{summary_model:'c'}].entries()) {
    options=item
    summaries.start({provider:'antigravity',store_id:'mock',session_id:'fixture-'+index})
    await t.waitFor(()=>assert.equal(finished,index+1))
  }
  await summaries.close()
  assert.deepEqual(calls,[['codex','a','high',true,'read-only'],['codex','c',null,true,'read-only']])
})
