import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSessionBrowser } from '../server/src/session-browser.mjs'
import { createSessionPinStore } from '../server/src/session-pin-store.mjs'
import { createSessionSummaries } from '../server/src/session-summary.mjs'

test('pin and explicit generation share an isolated worker; reads and unpin preserve the saved note', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tako-note-'))
  const databasePath = join(root, 'pins.sqlite')
  const store = createSessionPinStore({ databasePath })
  const ref = { provider: 'codex', store_id: 'local', session_id: 'original' }
  const adapter = { id: ref.provider, storeId: ref.store_id, readSession: async () => ref,
    messages: async (_, { order }) => ({ messages: [{ id: order, role: 'user', text: order === 'asc' ? '核对报表' : '等样本' }] }) }
  const config = {}
  const runs = []
  const started = Promise.withResolvers()
  const completion = Promise.withResolvers()
  const summaries = createSessionSummaries({ adapter, store, settings: { get: async () => ({ settings: config }) },
    registry: { resolve: async () => ({}), get: () => ({ createInteractiveSession({ run }) {
      runs.push(run)
      started.resolve()
      return { start: () => completion.promise }
    } }) }, workspace: root })
  const browser = createSessionBrowser({ adapters: [adapter], pins: store, summaries })
  t.after(async () => { await summaries.close(); store.close(); await rm(root, { recursive: true, force: true }) })
  assert.equal(browser.summary(ref.provider, ref.session_id, ref).summary, null)
  const pin = pinned => browser.setPin({ session: ref, pinned })
  async function checkPinPreservesNote(session) {
    const before = summaries.read(session)
    const result = await browser.setPin({ session, pinned: true })
    assert.equal(result.changed, true)
    assert.deepEqual(summaries.read(session), before)
    await browser.setPin({ session, pinned: false })
  }
  assert.equal((await pin(true)).changed, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.match(store.summary(ref).error, /设置/)
  assert.equal(store.list().length, 1)
  Object.assign(config, { summary_model: 'chosen-model', summary_effort: 'high' })
  assert.equal((await pin(true)).changed, false)
  assert.equal(runs.length, 0)
  await pin(false)
  await pin(true)
  await browser.generateSummary(ref.provider, ref.session_id, ref)
  await started.promise
  assert.equal(runs.length, 1)
  assert.equal(runs[0].resume_session_id, undefined)
  assert.equal(runs[0].ephemeral, true)
  assert.equal(runs[0].model, config.summary_model)
  assert.equal(runs[0].reasoning_effort, 'high')
  assert.match(runs[0].prompt, /核对报表/)
  assert.match(runs[0].prompt, /等样本/)
  const note = { goal: '目'.repeat(120), completed: '梳理字段', current: '核对', blockers: '等样本', todo: '验证报表' }
  assert.match(runs[0].prompt, /ELI10/)
  const edit = { ...note, goal: '核对三笔退款' }
  const save = (value, expected) => browser.saveSummary(ref.provider, ref.session_id, { ...ref, note: value, expected_note: expected })
  await assert.rejects(save(edit, null), { statusCode: 409 })
  completion.resolve({ status: 'succeeded', final_message: JSON.stringify(note) })
  await new Promise(resolve => setImmediate(resolve))
  await pin(false)
  assert.equal(store.summary(ref).note.goal.length, 100)
  assert.equal(store.summary(ref).status, 'ready')
  await checkPinPreservesNote(ref)
  delete config.summary_model
  await browser.generateSummary(ref.provider, ref.session_id, ref)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(store.summary(ref).status, 'failed')
  assert.equal(store.summary(ref).note.blockers, note.blockers)
  assert.equal(store.list().length, 0)
  await checkPinPreservesNote(ref)
  const original = store.summary(ref).note
  assert.equal((await save(edit, original)).summary.note.goal, edit.goal)
  await assert.rejects(save({ ...edit, todo: '过期修改' }, original), { statusCode: 409 })
  await assert.rejects(save({ ...edit, goal: '目'.repeat(101) }, edit), { statusCode: 400 })
  assert.deepEqual(store.summary(ref).note, edit)
  await checkPinPreservesNote(ref)
  const other = { ...ref, session_id: 'manual' }
  assert.deepEqual((await browser.saveSummary(other.provider, other.session_id, { ...other, note: edit, expected_note: null })).summary.note, edit)
  await checkPinPreservesNote(other)
  assert.equal(runs.length, 1)
  store.startSummary(ref)
  store.close()
  const reopened = createSessionPinStore({ databasePath })
  try {
    assert.deepEqual(reopened.summary(ref).note, edit)
    assert.match(reopened.summary(ref).error, /重启/)
  } finally { reopened.close() }
})
