import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import {
  createAntigravityRuntimeDefinition,
  extractAgyUserText,
  parseAgyModelsOutput,
} from '../server/src/runtime/adapters/antigravity.mjs'
import { createAntigravitySessionAdapter } from '../server/src/runtime/adapters/antigravity-sessions.mjs'
import { createAntigravityMessageProvider } from '../server/src/runtime/session-messaging/providers/antigravity.mjs'
import { createProcessSupervisor } from '../server/src/runtime/process-supervisor.mjs'
import { createAgentExecution } from '../server/src/agent-execution.mjs'

const SESSION_A = '11111111-1111-4111-8111-111111111111'
const SESSION_B = '22222222-2222-4222-8222-222222222222'

async function createFakeAgyHome() {
  const root = await mkdtemp(join(tmpdir(), 'tako-agy-test-'))
  const dbPath = join(root, 'conversation_summaries.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "",
      source text NOT NULL DEFAULT "",
      project_id text NOT NULL DEFAULT "",
      agent_name text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      battle_id text NOT NULL DEFAULT "",
      winning_conversation_id text NOT NULL DEFAULT "",
      not_fully_idle numeric NOT NULL DEFAULT false,
      killed numeric NOT NULL DEFAULT false,
      last_user_input_time datetime NOT NULL,
      last_user_input_step_index integer NOT NULL DEFAULT -1,
      app_data_dir text NOT NULL DEFAULT "",
      raw_summary BLOB,
      group_id TEXT NOT NULL DEFAULT ""
    );
    CREATE VIRTUAL TABLE conversations_fts USING fts5(
      conversation_id UNINDEXED, title, workspace, project, user_body, agent_body
    );
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    ) WITHOUT ROWID;
  `)
  db.prepare(`
    INSERT INTO conversation_summaries(
      conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
      parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    SESSION_A,
    '主会话测试',
    '帮我检查一下',
    4,
    '2026-12-10 06:00:00+00:00',
    JSON.stringify(['file:///tmp/project-a']),
    '',
    0,
    0,
    0,
    '2026-12-10 05:59:00+00:00',
  )
  db.prepare(`
    INSERT INTO conversation_summaries(
      conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
      parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    SESSION_B,
    '子会话测试',
    '子任务',
    2,
    '2026-12-10 06:01:00+00:00',
    JSON.stringify(['file:///tmp/project-a']),
    SESSION_A,
    1,
    0,
    0,
    '2026-12-10 06:00:30+00:00',
  )
  db.prepare('INSERT INTO conversations_fts(conversation_id, title, workspace, project, user_body, agent_body) VALUES (?, ?, ?, ?, ?, ?)')
    .run(SESSION_A, '主会话测试', '/tmp/project-a', '', '帮我检查一下', '已经检查完毕')
  db.prepare('INSERT INTO conversation_parents(conversation_id, parent_id) VALUES (?, ?)').run(SESSION_B, SESSION_A)
  db.close()

  const logDir = join(root, 'brain', SESSION_A, '.system_generated', 'logs')
  await mkdir(logDir, { recursive: true })
  await writeFile(join(logDir, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-10T05:59:00Z', content: '<USER_REQUEST>\n帮我检查一下\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 1, source: 'MODEL', type: 'GENERIC', created_at: '2026-12-10T05:59:10Z', content: '已经检查完毕' }),
  ].join('\n'))
  return root
}

test('parseAgyModelsOutput and extractAgyUserText parse CLI outputs cleanly', () => {
  const models = parseAgyModelsOutput('Fetching available models...\ngemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\ninvalid line!\n')
  assert.equal(models.length, 1)
  assert.equal(models[0].id, 'gemini-4-hydrogen-medium')
  assert.equal(models[0].displayName, 'Gemini 4 Hydrogen (Medium)')
  assert.equal(extractAgyUserText('<USER_REQUEST>\nhello world\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>'), 'hello world')
})

test('antigravity runtime builds invocation, parses stream-json events, and reads conversations', async () => {
  const root = await createFakeAgyHome()
  try {
    const def = createAntigravityRuntimeDefinition({ dataRoot: root })
    const invocation = await def.buildExecutionInvocation({
      launch: { executable: '/usr/local/bin/agy' },
      spec: {
        workspace: '/tmp/project-a',
        sandbox_mode: 'workspace-write',
        model: 'gemini-4-hydrogen-medium',
        reasoning_effort: 'medium',
        resume_session_id: SESSION_A,
        prompt: 'hello',
      },
    })
    assert.equal(invocation.command, '/usr/local/bin/agy')
    assert.equal(invocation.timeout_ms, null)
    assert.deepEqual(invocation.args, [
      '--output-format', 'stream-json',
      '--mode', 'accept-edits', '--sandbox',
      '--model', 'gemini-4-hydrogen-medium',
      '--effort', 'medium',
      '--conversation', SESSION_A,
      '--print=hello',
    ])

    const ctx = { runId: 'run-1', sequence: 1, observedAt: '2026-12-10T06:00:00Z' }
    const initEvents = def.parseEvent(JSON.stringify({ event: 'init', conversation_id: SESSION_A }), ctx)
    assert.equal(initEvents[0].type, 'session')
    assert.equal(initEvents[0].payload.session_id, SESSION_A)

    const deltaEvents = def.parseEvent(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'OK' },
    }), ctx)
    assert.equal(deltaEvents[0].type, 'assistant_delta')
    assert.equal(deltaEvents[0].payload.text, 'OK')

    const resultEvents = def.parseEvent(JSON.stringify({
      event: 'result',
      result: { status: 'ERROR', response: 'boom', usage: { total_tokens: 10 } },
    }), ctx)
    assert.equal(resultEvents[0].type, 'text_delta')
    assert.equal(resultEvents[1].payload.is_error, true)
    assert.equal(def.normalizeResult({ status: 'succeeded', usage: { is_error: true } }).status, 'failed')

    assert.equal(await def.sessionExists({ sessionId: SESSION_A }), true)
    assert.equal(await def.sessionExists({ sessionId: SESSION_B }), false)

    const conv = await def.readConversation({ run: { session_id: SESSION_A } })
    assert.equal(conv.messages.length, 2)
    assert.deepEqual(conv.messages.map((m) => [m.role, m.text]), [
      ['user', '帮我检查一下'],
      ['assistant', '已经检查完毕'],
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('antigravity session adapter lists, searches, resolves children, and reads messages', async () => {
  const root = await createFakeAgyHome()
  const adapter = createAntigravitySessionAdapter({ dataRoot: root })
  try {
    const listed = await adapter.list({ workspace: '/tmp/project-a', branch: '', query: '', archived: false, cursor: null, limit: 10 })
    assert.equal(listed.sessions.length, 2)
    assert.equal(listed.sessions[0].session_id, SESSION_B)
    assert.equal(listed.sessions[0].is_subagent, true)
    assert.equal(listed.sessions[0].native_parent.session_id, SESSION_A)

    const byId = await adapter.list({ workspace: '', branch: '', query: SESSION_A, archived: false, cursor: null, limit: 10 })
    assert.equal(byId.sessions.length, 1)
    assert.equal(byId.sessions[0].session_id, SESSION_A)

    const fts = await adapter.list({ workspace: '', branch: '', query: '检查完毕', archived: false, cursor: null, limit: 10 })
    assert.equal(fts.sessions.length, 1)
    assert.equal(fts.sessions[0].session_id, SESSION_A)

    const kids = await adapter.children(SESSION_A, { cursor: null, limit: 10 })
    assert.equal(kids.sessions.length, 1)
    assert.equal(kids.sessions[0].session_id, SESSION_B)

    const ws = await adapter.workspaces({ archived: false })
    assert.equal(ws.workspaces.length, 1)
    assert.equal(ws.workspaces[0].path, '/tmp/project-a')
    assert.equal(ws.workspaces[0].observed_count, 2)

    const msgs = await adapter.messages(SESSION_A, { order: 'asc', limit: 10, cursor: null, query: '' })
    assert.equal(msgs.messages.length, 2)
    assert.equal(msgs.messages[0].text, '帮我检查一下')
  } finally {
    adapter.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('antigravity session adapter deletes sessions via CLI and removes brain directory', async () => {
  const root = await createFakeAgyHome()
  const calls = []
  const adapter = createAntigravitySessionAdapter({
    dataRoot: root,
    executable: '/usr/local/bin/agy',
    runCommand: async (bin, args) => { calls.push([bin, args]); return { stdout: '', stderr: '' } },
  })
  try {
    await adapter.deleteSessions([SESSION_A])
    assert.deepEqual(calls, [['/usr/local/bin/agy', ['conversations', 'clean', '--yes', SESSION_A]]])
    let brainExists = true
    try { await readFile(join(root, 'brain', SESSION_A, '.system_generated', 'logs', 'transcript.jsonl')) } catch { brainExists = false }
    assert.equal(brainExists, false)
  } finally {
    adapter.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('antigravity message provider resolves workspace and supports terminal queue', async () => {
  const root = await createFakeAgyHome()
  const terminal = {
    id: 'terminal',
    async prepare() {},
    async execute() { return { kind: 'terminal_queued', pane_id: 'pane-1', native_message_id: null } },
  }
  const provider = createAntigravityMessageProvider({ dataRoot: root, terminal })
  try {
    const resolved = await provider.resolve({ session_id: SESSION_A })
    assert.equal(resolved.workspace, '/tmp/project-a')
    const caps = await provider.capabilities()
    assert.equal(caps[0].operation, 'queue')
    await provider.transports[0].prepare({}, 'queue')
    const receipt = await provider.transports[0].execute('queue', {})
    assert.equal(receipt.kind, 'terminal_queued')
  } finally {
    await provider.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('antigravity execution passes process supervisor validation and completes', async () => {
  const def = createAntigravityRuntimeDefinition()
  const registry = {
    async resolve() { return { executable: process.execPath, version: '1.5.27' } },
    get() {
      return {
        ...def,
        async buildExecutionInvocation({ spec }) {
          const base = await def.buildExecutionInvocation({ launch: { executable: process.execPath }, spec })
          return {
            ...base,
            command: process.execPath,
            args: ['-e', `console.log(JSON.stringify({event:"init",conversation_id:"${SESSION_A}"})); console.log(JSON.stringify({event:"step_update",step_update:{step_index:1,state:"DONE",step_type:"agent_response",text_delta:"OK"}})); console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:"OK",usage:{total_tokens:5}}}))`],
          }
        },
      }
    },
  }
  const execute = createAgentExecution({ registry, supervisor: createProcessSupervisor() })
  let spawned = false
  let seq = 0
  const events = []
  const result = await execute({
    runId: 'run-test',
    runtimeId: 'antigravity',
    spec: { workspace: tmpdir(), sandbox_mode: 'read-only', prompt: 'hi' },
    signal: new AbortController().signal,
    logs: null,
    onSpawn() { spawned = true },
    emit(event) { events.push(event) },
    nextSequence() { return ++seq },
  })
  assert.equal(spawned, true)
  assert.equal(result.status, 'succeeded')
  assert.equal(result.session_id, SESSION_A)
  assert.equal(events.some((e) => e.type === 'assistant_delta' && e.payload.text === 'OK'), true)
})
